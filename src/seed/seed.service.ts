import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import * as bcrypt from 'bcryptjs';
import {
  Organization,
  OrganizationDocument,
} from '../schemas/organization.schema';
import { Role, RoleDocument } from '../schemas/role.schema';
import { User, UserDocument } from '../schemas/user.schema';
import {
  Campaign,
  CampaignDocument,
  Session,
  SessionDocument,
} from '../schemas/session.schema';
import {
  Contact,
  ContactDocument,
  ContactGroup,
  ContactGroupDocument,
} from '../schemas/contact.schema';
import {
  ReportTemplate,
  ReportTemplateDocument,
} from '../schemas/report-template.schema';
import {
  SessionTemplate,
  SessionTemplateDocument,
} from '../schemas/session-template.schema';
import {
  SYSTEM_SESSION_TEMPLATES,
  SYSTEM_TEMPLATE_METADATA_KEYS,
} from '../templates/system-templates';
import { ADMIN_PERMS, ANALYST_PERMS, EMPLOYEE_PERMS } from './role-permission-sets';

export { ADMIN_PERMS, ANALYST_PERMS, EMPLOYEE_PERMS };

const HRNEXUSAI_PROFILE = {
  address: '1710 Greenwood Road, Pleasanton CA 94566',
  country: 'United States',
  description:
    'HR Nexus AI runs AI-assisted employee feedback — 1:1s, focus groups, and surveys that help leaders listen, learn, and act.',
  website: 'www.hrnexusai.example',
  domain: 'hello@hrnexusai.local',
  phone: '+1 925-640-6315',
  timezone: 'Los Angeles (PDT)',
  foundedYear: '2025',
  logoUrl: null as string | null,
  accentColor: '#2f5d4a',
  accentSoft: '#d9ebe2',
  tagline: 'Listen · Learn · Act',
  aiSystemPrompt:
    'Stay professional. Do not ask about protected health details or personal finances.',
  blockedTopics: ['salary negotiations', 'medical diagnoses'],
  piiRedactionEnabled: true,
  retentionDays: 365,
  archiveAfterDays: 90,
  softDeleteEnabled: true,
};

@Injectable()
export class SeedService implements OnModuleInit {
  private readonly logger = new Logger(SeedService.name);

  constructor(
    @InjectModel(Organization.name)
    private readonly orgs: Model<OrganizationDocument>,
    @InjectModel(Role.name) private readonly roles: Model<RoleDocument>,
    @InjectModel(User.name) private readonly users: Model<UserDocument>,
    @InjectModel(Session.name)
    private readonly sessions: Model<SessionDocument>,
    @InjectModel(Campaign.name)
    private readonly campaigns: Model<CampaignDocument>,
    @InjectModel(Contact.name)
    private readonly contacts: Model<ContactDocument>,
    @InjectModel(ContactGroup.name)
    private readonly groups: Model<ContactGroupDocument>,
    @InjectModel(ReportTemplate.name)
    private readonly templates: Model<ReportTemplateDocument>,
    @InjectModel(SessionTemplate.name)
    private readonly sessionTemplates: Model<SessionTemplateDocument>,
  ) {}

  async onModuleInit() {
    await this.ensureSystemTemplates();
    await this.ensureSessionOutlineTemplates();

    // Prefer hrnexusai; if only legacy acme/resonaai exists, rename it. Never set slug=hrnexusai when that slug already exists on another doc.
    const hrnexusOrg = await this.orgs.findOne({ slug: 'hrnexusai' });
    const resonaOrg = await this.orgs.findOne({ slug: 'resonaai' });
    const acmeOrg = await this.orgs.findOne({ slug: 'acme' });
    const existing = hrnexusOrg ?? resonaOrg ?? acmeOrg;

    if (existing) {
      const orgId = existing._id;
      await this.migrateAcmeToHrnexusai(orgId);

      const profileSet: Record<string, unknown> = {
        name: 'HR Nexus AI',
        address: existing.address ?? HRNEXUSAI_PROFILE.address,
        country: existing.country ?? HRNEXUSAI_PROFILE.country,
        description: HRNEXUSAI_PROFILE.description,
        website: HRNEXUSAI_PROFILE.website,
        domain: HRNEXUSAI_PROFILE.domain,
        phone: existing.phone ?? HRNEXUSAI_PROFILE.phone,
        timezone: existing.timezone ?? HRNEXUSAI_PROFILE.timezone,
        foundedYear: existing.foundedYear ?? HRNEXUSAI_PROFILE.foundedYear,
        logoUrl: existing.logoUrl ?? HRNEXUSAI_PROFILE.logoUrl,
        accentColor: existing.accentColor ?? HRNEXUSAI_PROFILE.accentColor,
        accentSoft: existing.accentSoft ?? HRNEXUSAI_PROFILE.accentSoft,
        tagline: existing.tagline ?? HRNEXUSAI_PROFILE.tagline,
        aiSystemPrompt:
          existing.aiSystemPrompt ?? HRNEXUSAI_PROFILE.aiSystemPrompt,
        blockedTopics: existing.blockedTopics?.length
          ? existing.blockedTopics
          : HRNEXUSAI_PROFILE.blockedTopics,
        piiRedactionEnabled:
          existing.piiRedactionEnabled ?? HRNEXUSAI_PROFILE.piiRedactionEnabled,
        retentionDays: existing.retentionDays ?? HRNEXUSAI_PROFILE.retentionDays,
        archiveAfterDays:
          existing.archiveAfterDays ?? HRNEXUSAI_PROFILE.archiveAfterDays,
        softDeleteEnabled:
          existing.softDeleteEnabled ?? HRNEXUSAI_PROFILE.softDeleteEnabled,
      };
      // Only rename legacy slug → hrnexusai when no hrnexusai org already exists
      if (
        !hrnexusOrg &&
        ((acmeOrg && String(existing._id) === String(acmeOrg._id)) ||
          (resonaOrg && String(existing._id) === String(resonaOrg._id)))
      ) {
        profileSet.slug = 'hrnexusai';
      }

      await this.orgs.updateOne({ _id: orgId }, { $set: profileSet });

      if (hrnexusOrg && (acmeOrg || resonaOrg)) {
        this.logger.warn(
          'Seed: both legacy + hrnexusai orgs present — using hrnexusai; leave/delete leftover legacy org manually if unused',
        );
      }

      await this.sessions.updateMany(
        {
          createdByName: {
            $in: [null, '', 'Acme Admin', 'Resona Admin'],
          },
        },
        { $set: { createdByName: 'HR Nexus Admin' } },
      );
      await this.ensureOrgDirectory(String(orgId));
      await this.ensureDemoUsers(orgId);
      await this.ensureEmployeeAssignments(orgId);
      await this.ensureDemoCampaign(orgId);
      this.logger.log(
        'Seed skipped org create — ensured contacts/templates/users/campaigns/profile',
      );
      return;
    }

    const org = await this.orgs.create({
      name: 'HR Nexus AI',
      slug: 'hrnexusai',
      ...HRNEXUSAI_PROFILE,
    });
    const adminRole = await this.roles.create({
      orgId: org._id,
      name: 'Admin',
      permissions: ADMIN_PERMS,
    });
    await this.roles.create({
      orgId: org._id,
      name: 'Employee',
      permissions: EMPLOYEE_PERMS,
    });
    await this.roles.create({
      orgId: org._id,
      name: 'Analyst',
      permissions: ANALYST_PERMS,
    });

    const passwordHash = await bcrypt.hash('password123', 10);
    const admin = await this.users.create({
      orgId: org._id,
      email: 'admin@hrnexusai.local',
      name: 'HR Nexus Admin',
      passwordHash,
      roleId: adminRole._id,
      locale: 'en',
    });

    await this.ensureDemoUsers(org._id, passwordHash);
    await this.ensureOrgDirectory(String(org._id));

    await this.sessions.insertMany([
      {
        orgId: org._id,
        title: 'Onboarding Support & Belonging',
        type: 'one_on_one',
        status: 'ongoing',
        startAt: new Date(),
        endAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
        createdBy: admin._id,
        createdByName: admin.name,
        campaignId: null,
        progress: {
          invited: 12,
          completed: 4,
          percent: 33,
          health: 'on_track',
        },
        favorite: true,
        topics: [
          { id: 't1', title: 'First-week experience', order: 1 },
          { id: 't2', title: 'Belonging & support', order: 2 },
        ],
        goalPrompt:
          'Understand how new hires feel supported in their first 30 days.',
        wizardStep: 'schedule',
        entryMode: 'blank',
      },
      {
        orgId: org._id,
        title: 'Q3 Engagement Pulse',
        type: 'survey',
        status: 'ongoing',
        startAt: new Date(),
        endAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        createdBy: admin._id,
        createdByName: admin.name,
        campaignId: null,
        progress: {
          invited: 240,
          completed: 88,
          percent: 37,
          health: 'behind',
        },
        favorite: false,
        topics: [
          { id: 't1', title: 'Loyalty drivers', order: 1 },
          { id: 't2', title: 'Team communication', order: 2 },
        ],
        goalPrompt: 'Measure engagement and loyalty across the org.',
        wizardStep: 'schedule',
        entryMode: 'blank',
      },
    ]);

    await this.ensureEmployeeAssignments(org._id);
    await this.ensureDemoCampaign(org._id);

    this.logger.log(
      'Seeded HR Nexus AI org — admin@hrnexusai.local / employee@hrnexusai.local / analyst@hrnexusai.local (password123)',
    );
  }

  /** Rename legacy @acme.local / @resonaai.local demo accounts to @hrnexusai.local (idempotent). */
  private async migrateAcmeToHrnexusai(orgId: Types.ObjectId) {
    const renames: Array<{ from: string; to: string; name: string }> = [
      {
        from: 'admin@acme.local',
        to: 'admin@hrnexusai.local',
        name: 'HR Nexus Admin',
      },
      {
        from: 'employee@acme.local',
        to: 'employee@hrnexusai.local',
        name: 'HR Nexus Employee',
      },
      {
        from: 'analyst@acme.local',
        to: 'analyst@hrnexusai.local',
        name: 'HR Nexus Analyst',
      },
      {
        from: 'admin@resonaai.local',
        to: 'admin@hrnexusai.local',
        name: 'HR Nexus Admin',
      },
      {
        from: 'employee@resonaai.local',
        to: 'employee@hrnexusai.local',
        name: 'HR Nexus Employee',
      },
      {
        from: 'analyst@resonaai.local',
        to: 'analyst@hrnexusai.local',
        name: 'HR Nexus Analyst',
      },
    ];
    for (const { from, to, name } of renames) {
      // email is globally unique — don't scope by orgId
      const legacy = await this.users.findOne({ email: from });
      if (!legacy) continue;

      const already = await this.users.findOne({ email: to });
      if (already) {
        await this.users.deleteOne({ _id: legacy._id });
        this.logger.log(`Seed migrate: removed leftover ${from} (kept ${to})`);
        continue;
      }

      await this.users.updateOne(
        { _id: legacy._id },
        { $set: { email: to, name, orgId } },
      );
    }
    await this.users.updateOne(
      {
        email: 'admin@hrnexusai.local',
        name: { $in: ['Acme Admin', 'Resona Admin', ''] },
      },
      { $set: { name: 'HR Nexus Admin' } },
    );

    const legacyContacts = await this.contacts
      .find({ email: { $regex: /@(acme|resonaai)\.local$/i } })
      .lean();
    for (const c of legacyContacts) {
      const nextEmail = String(c.email)
        .toLowerCase()
        .replace(/@(acme|resonaai)\.local$/i, '@hrnexusai.local');
      const clash = await this.contacts.findOne({
        orgId,
        email: nextEmail,
      });
      if (clash) {
        await this.contacts.deleteOne({ _id: c._id });
        continue;
      }
      await this.contacts.updateOne(
        { _id: c._id },
        { $set: { email: nextEmail, orgId } },
      );
    }
  }

  private async ensureDemoUsers(orgId: Types.ObjectId, passwordHash?: string) {
    const hash = passwordHash ?? (await bcrypt.hash('password123', 10));

    const employeeRole = await this.roles.findOneAndUpdate(
      { orgId, name: 'Employee' },
      {
        $setOnInsert: { orgId, name: 'Employee', permissions: EMPLOYEE_PERMS },
      },
      { upsert: true, new: true },
    );
    const analystRole = await this.roles.findOneAndUpdate(
      { orgId, name: 'Analyst' },
      { $setOnInsert: { orgId, name: 'Analyst', permissions: ANALYST_PERMS } },
      { upsert: true, new: true },
    );
    await this.roles.findOneAndUpdate(
      { orgId, name: 'Admin' },
      { $setOnInsert: { orgId, name: 'Admin', permissions: ADMIN_PERMS } },
      { upsert: true, new: true },
    );

    const employeeUser = await this.users.findOneAndUpdate(
      { email: 'employee@hrnexusai.local' },
      {
        $setOnInsert: {
          orgId,
          email: 'employee@hrnexusai.local',
          name: 'HR Nexus Employee',
          passwordHash: hash,
          roleId: employeeRole._id,
          locale: 'en',
        },
      },
      { upsert: true, new: true },
    );
    await this.ensureEmployeeContact(orgId, employeeUser?._id ?? null);

    await this.users.findOneAndUpdate(
      { email: 'analyst@hrnexusai.local' },
      {
        $setOnInsert: {
          orgId,
          email: 'analyst@hrnexusai.local',
          name: 'HR Nexus Analyst',
          passwordHash: hash,
          roleId: analystRole._id,
          locale: 'en',
        },
      },
      { upsert: true },
    );
  }

  /**
   * Directory entry for the demo employee login, so it appears in the session participant
   * picker. Keyed on (orgId, email) → re-running never duplicates. The contact is linked to the
   * login (userId) because launch only assigns contacts that have a linked user account.
   */
  private async ensureEmployeeContact(
    orgId: Types.ObjectId,
    userId: Types.ObjectId | null,
  ) {
    const email = 'employee@hrnexusai.local';
    await this.contacts.updateOne(
      { orgId, email },
      {
        $setOnInsert: {
          orgId,
          email,
          name: 'HR Nexus Employee',
          contactType: 'employee',
        },
      },
      { upsert: true },
    );
    if (userId) {
      // Link only when not already linked, so an existing (possibly manual) link is never overwritten.
      await this.contacts.updateOne(
        { orgId, email, userId: null },
        { $set: { userId } },
      );
    }
  }

  /** Assign employee user to open sessions so Phase 2 take/submit works. */
  private async ensureEmployeeAssignments(orgId: Types.ObjectId) {
    const employee = await this.users.findOne({
      email: 'employee@hrnexusai.local',
    });
    if (!employee) return;

    const userId = String(employee._id);
    const open = await this.sessions.find({
      orgId,
      status: { $in: ['ongoing', 'scheduled'] },
    });

    const defaultTopics: Record<
      string,
      { id: string; title: string; order: number }[]
    > = {
      one_on_one: [
        { id: 't1', title: 'First-week experience', order: 1 },
        { id: 't2', title: 'Belonging & support', order: 2 },
      ],
      survey: [
        { id: 't1', title: 'Loyalty drivers', order: 1 },
        { id: 't2', title: 'Team communication', order: 2 },
      ],
    };

    for (const session of open) {
      const ids = Array.isArray(session.participantIds)
        ? [...session.participantIds]
        : [];
      let dirty = false;
      if (!ids.includes(userId)) {
        ids.push(userId);
        session.participantIds = ids;
        dirty = true;
      }
      // Employee assignment/listing keys on assignedUserIds (User ids); keep demo data consistent.
      const assigned = Array.isArray(session.assignedUserIds) ? [...session.assignedUserIds] : [];
      if (!assigned.includes(userId)) {
        assigned.push(userId);
        session.assignedUserIds = assigned;
        dirty = true;
      }
      if (!Array.isArray(session.topics) || session.topics.length === 0) {
        session.topics =
          defaultTopics[String(session.type)] ?? defaultTopics.survey;
        dirty = true;
      }
      if (dirty) {
        session.progress = {
          invited: Math.max(session.progress?.invited ?? 0, ids.length),
          completed: session.progress?.completed ?? 0,
          percent: session.progress?.percent ?? 0,
          health: session.progress?.health ?? 'on_track',
        };
        await session.save();
      }
    }
  }

  private async ensureSystemTemplates() {
    // Added after the first three, so existing installs get it too. Insert-only:
    // an existing Custom template is never changed.
    await this.templates.updateOne(
      { orgId: null, kind: 'custom' },
      {
        $setOnInsert: {
          orgId: null,
          name: 'Custom report',
          description:
            'Your own sections and questions, set up when the report is generated.',
          kind: 'custom',
          sessionTypes: ['one_on_one', 'survey'],
        },
      },
      { upsert: true },
    );
    const count = await this.templates.countDocuments({
      orgId: null,
      kind: { $ne: 'custom' },
    });
    if (count > 0) return;
    await this.templates.insertMany([
      {
        orgId: null,
        name: 'Executive summary',
        description: 'High-level themes, quotes, and recommended actions.',
        kind: 'summary',
        sessionTypes: ['one_on_one', 'survey'],
      },
      {
        orgId: null,
        name: 'Theme deep-dive',
        description: 'Clustered themes with frequency and sentiment.',
        kind: 'themes',
        sessionTypes: ['one_on_one', 'survey'],
      },
      {
        orgId: null,
        name: 'Scorecard',
        description: 'Numeric scores and trend-ready metrics for surveys.',
        kind: 'scores',
        sessionTypes: ['survey'],
      },
    ]);
  }

  /**
   * Seeds the built-in templates (see system-templates.ts). Safe to re-run:
   * a template is only inserted when no system template with that name
   * exists, and existing templates only get metadata fields they lack —
   * values already stored (including edits) are never overwritten.
   */
  private async ensureSessionOutlineTemplates() {
    let inserted = 0;
    let backfilled = 0;
    for (const tpl of SYSTEM_SESSION_TEMPLATES) {
      const doc = {
        ...tpl,
        orgId: null,
        visibility: 'system' as const,
        createdBy: null,
        version: 1,
      };
      const res = await this.sessionTemplates.updateOne(
        { orgId: null, name: tpl.name },
        { $setOnInsert: doc },
        { upsert: true },
      );
      if (res.upsertedCount > 0) {
        inserted++;
        continue;
      }

      const existing = await this.sessionTemplates
        .findOne({ orgId: null, name: tpl.name })
        .lean();
      if (!existing) continue;
      const missing: Record<string, unknown> = {};
      for (const key of SYSTEM_TEMPLATE_METADATA_KEYS) {
        if ((existing as Record<string, unknown>)[key] === undefined) {
          missing[key] = doc[key];
        }
      }
      if (Object.keys(missing).length === 0) continue;
      await this.sessionTemplates.updateOne(
        { _id: existing._id },
        { $set: missing },
      );
      backfilled++;
    }
    if (inserted || backfilled) {
      this.logger.log(
        `Session templates: ${inserted} inserted, ${backfilled} backfilled with metadata`,
      );
    }
  }

  /** Phase 3 exit: one recurring campaign with 3 sessions on the board. */
  private async ensureDemoCampaign(orgId: Types.ObjectId) {
    const existing = await this.campaigns.findOne({
      orgId,
      title: 'Quarterly Engagement Pulse',
    });
    if (existing) return;

    const admin = await this.users.findOne({ email: 'admin@hrnexusai.local' });
    if (!admin) return;

    // 'Engagement pulse survey' is the pre-v2 name kept in older databases.
    const surveyTpl = await this.sessionTemplates.findOne({
      orgId: null,
      name: { $in: ['Employee Engagement Pulse', 'Engagement pulse survey'] },
    });

    const campaign = await this.campaigns.create({
      orgId,
      title: 'Quarterly Engagement Pulse',
      type: 'recurring',
      status: 'ongoing',
      startAt: new Date(),
      endAt: new Date(Date.now() + 42 * 24 * 60 * 60 * 1000),
      createdBy: admin._id,
      createdByName: admin.name,
      cadence: 'quarterly',
      sessionTemplateId: surveyTpl?._id ?? null,
      sessionsCompleted: 0,
      sessionsTotal: 3,
      percent: 0,
      health: 'on_track',
    });

    const topics = surveyTpl?.topics?.length
      ? surveyTpl.topics
      : [
          { id: 't1', title: 'Clarity of priorities', order: 1 },
          { id: 't2', title: 'Workload balance', order: 2 },
          { id: 't3', title: 'Likelihood to recommend', order: 3 },
        ];

    const windowMs = 14 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    await this.sessions.insertMany(
      [1, 2, 3].map((round) => {
        const startAt = new Date(now + (round - 1) * windowMs);
        const endAt = new Date(
          startAt.getTime() + windowMs - 24 * 60 * 60 * 1000,
        );
        return {
          orgId,
          title: `Quarterly Engagement Pulse — Round ${round}`,
          type: 'survey',
          status: round === 1 ? 'ongoing' : 'scheduled',
          startAt,
          endAt,
          createdBy: admin._id,
          createdByName: admin.name,
          campaignId: campaign._id,
          progress: {
            invited: 50,
            completed: round === 1 ? 12 : 0,
            percent: round === 1 ? 24 : 0,
            health: round === 1 ? 'on_track' : 'no_schedule',
          },
          favorite: false,
          topics,
          goalPrompt:
            surveyTpl?.goalPrompt ?? 'Track engagement trends across the org.',
          wizardStep: 'schedule',
          entryMode: 'blank',
          tone: surveyTpl?.tone ?? 'neutral',
          reportTemplateId: null,
          participantIds: [],
        };
      }),
    );

    this.logger.log('Seeded recurring campaign with 3 sessions');
  }

  private async ensureOrgDirectory(orgId: string) {
    const orgObjectId = new Types.ObjectId(orgId);
    const groupCount = await this.groups.countDocuments({ orgId: orgObjectId });
    if (groupCount === 0) {
      const eng = await this.groups.create({
        orgId: orgObjectId,
        name: 'Engineering',
        memberCount: 3,
      });
      const people = await this.groups.create({
        orgId: orgObjectId,
        name: 'People Ops',
        memberCount: 2,
      });

      await this.contacts.insertMany([
        {
          orgId: orgObjectId,
          name: 'Aarav Sharma',
          email: 'aarav@hrnexusai.local',
          department: 'Engineering',
          groupIds: [eng._id],
          contactType: 'employee',
        },
        {
          orgId: orgObjectId,
          name: 'Priya Nair',
          email: 'priya@hrnexusai.local',
          department: 'Engineering',
          groupIds: [eng._id],
          contactType: 'employee',
        },
        {
          orgId: orgObjectId,
          name: 'Sam Chen',
          email: 'sam@hrnexusai.local',
          department: 'Engineering',
          groupIds: [eng._id],
          contactType: 'employee',
        },
        {
          orgId: orgObjectId,
          name: 'Maya Lopez',
          email: 'maya@hrnexusai.local',
          department: 'People Ops',
          groupIds: [people._id],
          contactType: 'employee',
        },
        {
          orgId: orgObjectId,
          name: 'Jordan Lee',
          email: 'jordan@hrnexusai.local',
          department: 'People Ops',
          groupIds: [people._id],
          contactType: 'employee',
        },
      ]);
    }
  }
}
