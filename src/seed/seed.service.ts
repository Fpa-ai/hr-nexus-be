import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../prisma/prisma.service';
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

const DEFAULT_PROGRESS = {
  invited: 0,
  completed: 0,
  percent: 0,
  health: 'no_schedule',
};

@Injectable()
export class SeedService implements OnModuleInit {
  private readonly logger = new Logger(SeedService.name);

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit() {
    await this.ensureSystemTemplates();
    await this.ensureSessionOutlineTemplates();

    const hrnexusOrg = await this.prisma.organization.findFirst({ where: { slug: 'hrnexusai' } });
    const resonaOrg = await this.prisma.organization.findFirst({ where: { slug: 'resonaai' } });
    const acmeOrg = await this.prisma.organization.findFirst({ where: { slug: 'acme' } });
    const existing = hrnexusOrg ?? resonaOrg ?? acmeOrg;

    if (existing) {
      const orgId = existing.id;
      await this.migrateAcmeToHrnexusai(orgId);

      const profileSet: Prisma.OrganizationUpdateInput = {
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
        aiSystemPrompt: existing.aiSystemPrompt ?? HRNEXUSAI_PROFILE.aiSystemPrompt,
        blockedTopics: existing.blockedTopics?.length
          ? existing.blockedTopics
          : HRNEXUSAI_PROFILE.blockedTopics,
        piiRedactionEnabled:
          existing.piiRedactionEnabled ?? HRNEXUSAI_PROFILE.piiRedactionEnabled,
        retentionDays: existing.retentionDays ?? HRNEXUSAI_PROFILE.retentionDays,
        archiveAfterDays: existing.archiveAfterDays ?? HRNEXUSAI_PROFILE.archiveAfterDays,
        softDeleteEnabled: existing.softDeleteEnabled ?? HRNEXUSAI_PROFILE.softDeleteEnabled,
      };
      if (
        !hrnexusOrg &&
        ((acmeOrg && existing.id === acmeOrg.id) || (resonaOrg && existing.id === resonaOrg.id))
      ) {
        profileSet.slug = 'hrnexusai';
      }

      await this.prisma.organization.update({
        where: { id: orgId },
        data: profileSet,
      });

      if (hrnexusOrg && (acmeOrg || resonaOrg)) {
        this.logger.warn(
          'Seed: both legacy + hrnexusai orgs present — using hrnexusai; leave/delete leftover legacy org manually if unused',
        );
      }

      await this.prisma.session.updateMany({
        where: {
          createdByName: { in: ['', 'Acme Admin', 'Resona Admin'] },
        },
        data: { createdByName: 'HR Nexus Admin' },
      });
      await this.ensureOrgDirectory(orgId);
      await this.ensureDemoUsers(orgId);
      await this.ensureEmployeeAssignments(orgId);
      await this.ensureDemoCampaign(orgId);
      this.logger.log(
        'Seed skipped org create — ensured contacts/templates/users/campaigns/profile',
      );
      return;
    }

    const org = await this.prisma.organization.create({
      data: {
        name: 'HR Nexus AI',
        slug: 'hrnexusai',
        ...HRNEXUSAI_PROFILE,
      },
    });
    const adminRole = await this.prisma.role.create({
      data: { orgId: org.id, name: 'Admin', permissions: [...ADMIN_PERMS] },
    });
    await this.prisma.role.create({
      data: { orgId: org.id, name: 'Employee', permissions: [...EMPLOYEE_PERMS] },
    });
    await this.prisma.role.create({
      data: { orgId: org.id, name: 'Analyst', permissions: [...ANALYST_PERMS] },
    });

    const passwordHash = await bcrypt.hash('password123', 10);
    const admin = await this.prisma.user.create({
      data: {
        orgId: org.id,
        email: 'admin@hrnexusai.local',
        name: 'HR Nexus Admin',
        passwordHash,
        roleId: adminRole.id,
        locale: 'en',
      },
    });

    await this.ensureDemoUsers(org.id, passwordHash);
    await this.ensureOrgDirectory(org.id);

    await this.prisma.session.createMany({
      data: [
        {
          orgId: org.id,
          title: 'Onboarding Support & Belonging',
          type: 'one_on_one',
          status: 'ongoing',
          startAt: new Date(),
          endAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
          createdBy: admin.id,
          createdByName: admin.name,
          campaignId: null,
          progress: {
            invited: 12,
            completed: 4,
            percent: 33,
            health: 'on_track',
          } as unknown as Prisma.InputJsonValue,
          favorite: true,
          topics: [
            { id: 't1', title: 'First-week experience', order: 1 },
            { id: 't2', title: 'Belonging & support', order: 2 },
          ] as unknown as Prisma.InputJsonValue,
          goalPrompt: 'Understand how new hires feel supported in their first 30 days.',
          wizardStep: 'schedule',
          entryMode: 'blank',
        },
        {
          orgId: org.id,
          title: 'Q3 Engagement Pulse',
          type: 'survey',
          status: 'ongoing',
          startAt: new Date(),
          endAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          createdBy: admin.id,
          createdByName: admin.name,
          campaignId: null,
          progress: {
            invited: 240,
            completed: 88,
            percent: 37,
            health: 'behind',
          } as unknown as Prisma.InputJsonValue,
          favorite: false,
          topics: [
            { id: 't1', title: 'Loyalty drivers', order: 1 },
            { id: 't2', title: 'Team communication', order: 2 },
          ] as unknown as Prisma.InputJsonValue,
          goalPrompt: 'Measure engagement and loyalty across the org.',
          wizardStep: 'schedule',
          entryMode: 'blank',
        },
      ],
    });

    await this.ensureEmployeeAssignments(org.id);
    await this.ensureDemoCampaign(org.id);

    this.logger.log(
      'Seeded HR Nexus AI org — admin@hrnexusai.local / employee@hrnexusai.local / analyst@hrnexusai.local (password123)',
    );
  }

  private async migrateAcmeToHrnexusai(orgId: string) {
    const renames: Array<{ from: string; to: string; name: string }> = [
      { from: 'admin@acme.local', to: 'admin@hrnexusai.local', name: 'HR Nexus Admin' },
      { from: 'employee@acme.local', to: 'employee@hrnexusai.local', name: 'HR Nexus Employee' },
      { from: 'analyst@acme.local', to: 'analyst@hrnexusai.local', name: 'HR Nexus Analyst' },
      { from: 'admin@resonaai.local', to: 'admin@hrnexusai.local', name: 'HR Nexus Admin' },
      { from: 'employee@resonaai.local', to: 'employee@hrnexusai.local', name: 'HR Nexus Employee' },
      { from: 'analyst@resonaai.local', to: 'analyst@hrnexusai.local', name: 'HR Nexus Analyst' },
    ];
    for (const { from, to, name } of renames) {
      const legacy = await this.prisma.user.findFirst({ where: { email: from } });
      if (!legacy) continue;

      const already = await this.prisma.user.findFirst({ where: { email: to } });
      if (already) {
        await this.prisma.user.delete({ where: { id: legacy.id } });
        this.logger.log(`Seed migrate: removed leftover ${from} (kept ${to})`);
        continue;
      }

      await this.prisma.user.update({
        where: { id: legacy.id },
        data: { email: to, name, orgId },
      });
    }
    await this.prisma.user.updateMany({
      where: {
        email: 'admin@hrnexusai.local',
        name: { in: ['Acme Admin', 'Resona Admin', ''] },
      },
      data: { name: 'HR Nexus Admin' },
    });

    const legacyContacts = await this.prisma.contact.findMany({
      where: {
        OR: [
          { email: { endsWith: '@acme.local', mode: 'insensitive' } },
          { email: { endsWith: '@resonaai.local', mode: 'insensitive' } },
        ],
      },
    });
    for (const c of legacyContacts) {
      const nextEmail = c.email
        .toLowerCase()
        .replace(/@(acme|resonaai)\.local$/i, '@hrnexusai.local');
      const clash = await this.prisma.contact.findFirst({
        where: { orgId, email: nextEmail },
      });
      if (clash) {
        await this.prisma.contact.delete({ where: { id: c.id } });
        continue;
      }
      await this.prisma.contact.update({
        where: { id: c.id },
        data: { email: nextEmail, orgId },
      });
    }
  }

  private async ensureDemoUsers(orgId: string, passwordHash?: string) {
    const hash = passwordHash ?? (await bcrypt.hash('password123', 10));

    const employeeRole = await this.prisma.role.upsert({
      where: { orgId_name: { orgId, name: 'Employee' } },
      create: { orgId, name: 'Employee', permissions: [...EMPLOYEE_PERMS] },
      update: {},
    });
    const analystRole = await this.prisma.role.upsert({
      where: { orgId_name: { orgId, name: 'Analyst' } },
      create: { orgId, name: 'Analyst', permissions: [...ANALYST_PERMS] },
      update: {},
    });
    await this.prisma.role.upsert({
      where: { orgId_name: { orgId, name: 'Admin' } },
      create: { orgId, name: 'Admin', permissions: [...ADMIN_PERMS] },
      update: {},
    });

    const employeeUser = await this.prisma.user.upsert({
      where: { email: 'employee@hrnexusai.local' },
      create: {
        orgId,
        email: 'employee@hrnexusai.local',
        name: 'HR Nexus Employee',
        passwordHash: hash,
        roleId: employeeRole.id,
        locale: 'en',
      },
      update: {},
    });
    await this.ensureEmployeeContact(orgId, employeeUser.id);

    await this.prisma.user.upsert({
      where: { email: 'analyst@hrnexusai.local' },
      create: {
        orgId,
        email: 'analyst@hrnexusai.local',
        name: 'HR Nexus Analyst',
        passwordHash: hash,
        roleId: analystRole.id,
        locale: 'en',
      },
      update: {},
    });
  }

  private async ensureEmployeeContact(orgId: string, userId: string | null) {
    const email = 'employee@hrnexusai.local';
    await this.prisma.contact.upsert({
      where: { orgId_email: { orgId, email } },
      create: {
        orgId,
        email,
        name: 'HR Nexus Employee',
        contactType: 'employee',
        userId,
      },
      update: {},
    });
    if (userId) {
      await this.prisma.contact.updateMany({
        where: { orgId, email, userId: null },
        data: { userId },
      });
    }
  }

  private async ensureEmployeeAssignments(orgId: string) {
    const employee = await this.prisma.user.findFirst({
      where: { email: 'employee@hrnexusai.local' },
    });
    if (!employee) return;

    const userId = employee.id;
    const open = await this.prisma.session.findMany({
      where: { orgId, status: { in: ['ongoing', 'scheduled'] } },
    });

    const defaultTopics: Record<string, { id: string; title: string; order: number }[]> = {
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
      const participantIds = [...session.participantIds];
      const assignedUserIds = [...session.assignedUserIds];
      let dirty = false;
      if (!participantIds.includes(userId)) {
        participantIds.push(userId);
        dirty = true;
      }
      if (!assignedUserIds.includes(userId)) {
        assignedUserIds.push(userId);
        dirty = true;
      }
      const topicsJson = session.topics;
      const topicsEmpty =
        !Array.isArray(topicsJson) || (Array.isArray(topicsJson) && topicsJson.length === 0);
      const topics = topicsEmpty
        ? (defaultTopics[session.type] ?? defaultTopics.survey)
        : undefined;
      if (topics) dirty = true;

      if (!dirty) continue;

      const progress = (session.progress as Record<string, unknown>) ?? {};
      await this.prisma.session.update({
        where: { id: session.id },
        data: {
          participantIds,
          assignedUserIds,
          ...(topics
            ? { topics: topics as unknown as Prisma.InputJsonValue }
            : {}),
          progress: {
            invited: Math.max(Number(progress.invited ?? 0), participantIds.length),
            completed: Number(progress.completed ?? 0),
            percent: Number(progress.percent ?? 0),
            health: String(progress.health ?? 'on_track'),
          } as unknown as Prisma.InputJsonValue,
        },
      });
    }
  }

  private async ensureSystemTemplates() {
    const custom = await this.prisma.reportTemplate.findFirst({
      where: { orgId: null, kind: 'custom' },
    });
    if (!custom) {
      await this.prisma.reportTemplate.create({
        data: {
          orgId: null,
          name: 'Custom report',
          description:
            'Your own sections and questions, set up when the report is generated.',
          kind: 'custom',
          sessionTypes: ['one_on_one', 'survey'],
        },
      });
    }

    const count = await this.prisma.reportTemplate.count({
      where: { orgId: null, kind: { not: 'custom' } },
    });
    if (count > 0) return;
    await this.prisma.reportTemplate.createMany({
      data: [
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
      ],
    });
  }

  private async ensureSessionOutlineTemplates() {
    let inserted = 0;
    let backfilled = 0;
    for (const tpl of SYSTEM_SESSION_TEMPLATES) {
      const existing = await this.prisma.sessionTemplate.findFirst({
        where: { orgId: null, name: tpl.name },
      });
      if (!existing) {
        await this.prisma.sessionTemplate.create({
          data: {
            ...tpl,
            orgId: null,
            visibility: 'system',
            createdBy: null,
            version: 1,
            topics: tpl.topics as unknown as Prisma.InputJsonValue,
          },
        });
        inserted++;
        continue;
      }

      const missing: Prisma.SessionTemplateUpdateInput = {};
      for (const key of SYSTEM_TEMPLATE_METADATA_KEYS) {
        const k = key as keyof typeof tpl;
        if ((existing as Record<string, unknown>)[key] === undefined && tpl[k] !== undefined) {
          (missing as Record<string, unknown>)[key] =
            k === 'topics' ? (tpl.topics as unknown as Prisma.InputJsonValue) : tpl[k];
        }
      }
      if (Object.keys(missing).length === 0) continue;
      await this.prisma.sessionTemplate.update({
        where: { id: existing.id },
        data: missing,
      });
      backfilled++;
    }
    if (inserted || backfilled) {
      this.logger.log(
        `Session templates: ${inserted} inserted, ${backfilled} backfilled with metadata`,
      );
    }
  }

  private async ensureDemoCampaign(orgId: string) {
    const existing = await this.prisma.campaign.findFirst({
      where: { orgId, title: 'Quarterly Engagement Pulse' },
    });
    if (existing) return;

    const admin = await this.prisma.user.findFirst({
      where: { email: 'admin@hrnexusai.local' },
    });
    if (!admin) return;

    const surveyTpl = await this.prisma.sessionTemplate.findFirst({
      where: {
        orgId: null,
        name: { in: ['Employee Engagement Pulse', 'Engagement pulse survey'] },
      },
    });

    const campaign = await this.prisma.campaign.create({
      data: {
        orgId,
        title: 'Quarterly Engagement Pulse',
        type: 'recurring',
        status: 'ongoing',
        startAt: new Date(),
        endAt: new Date(Date.now() + 42 * 24 * 60 * 60 * 1000),
        createdBy: admin.id,
        createdByName: admin.name,
        cadence: 'quarterly',
        sessionTemplateId: surveyTpl?.id ?? null,
        sessionsCompleted: 0,
        sessionsTotal: 3,
        percent: 0,
        health: 'on_track',
      },
    });

    const topics =
      surveyTpl && Array.isArray(surveyTpl.topics) && surveyTpl.topics.length
        ? (surveyTpl.topics as unknown as Prisma.InputJsonValue)
        : ([
            { id: 't1', title: 'Clarity of priorities', order: 1 },
            { id: 't2', title: 'Workload balance', order: 2 },
            { id: 't3', title: 'Likelihood to recommend', order: 3 },
          ] as unknown as Prisma.InputJsonValue);

    const windowMs = 14 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    await this.prisma.session.createMany({
      data: [1, 2, 3].map((round) => {
        const startAt = new Date(now + (round - 1) * windowMs);
        const endAt = new Date(startAt.getTime() + windowMs - 24 * 60 * 60 * 1000);
        return {
          orgId,
          title: `Quarterly Engagement Pulse — Round ${round}`,
          type: 'survey',
          status: round === 1 ? 'ongoing' : 'scheduled',
          startAt,
          endAt,
          createdBy: admin.id,
          createdByName: admin.name,
          campaignId: campaign.id,
          progress: {
            invited: 50,
            completed: round === 1 ? 12 : 0,
            percent: round === 1 ? 24 : 0,
            health: round === 1 ? 'on_track' : 'no_schedule',
          } as unknown as Prisma.InputJsonValue,
          favorite: false,
          topics,
          goalPrompt: surveyTpl?.goalPrompt ?? 'Track engagement trends across the org.',
          wizardStep: 'schedule',
          entryMode: 'blank',
          tone: surveyTpl?.tone ?? 'neutral',
        };
      }),
    });

    this.logger.log('Seeded recurring campaign with 3 sessions');
  }

  private async ensureOrgDirectory(orgId: string) {
    const groupCount = await this.prisma.contactGroup.count({ where: { orgId } });
    if (groupCount === 0) {
      const eng = await this.prisma.contactGroup.create({
        data: { orgId, name: 'Engineering', memberCount: 3 },
      });
      const people = await this.prisma.contactGroup.create({
        data: { orgId, name: 'People Ops', memberCount: 2 },
      });

      await this.prisma.contact.createMany({
        data: [
          {
            orgId,
            name: 'Aarav Sharma',
            email: 'aarav@hrnexusai.local',
            department: 'Engineering',
            groupIds: [eng.id],
            contactType: 'employee',
          },
          {
            orgId,
            name: 'Priya Nair',
            email: 'priya@hrnexusai.local',
            department: 'Engineering',
            groupIds: [eng.id],
            contactType: 'employee',
          },
          {
            orgId,
            name: 'Sam Chen',
            email: 'sam@hrnexusai.local',
            department: 'Engineering',
            groupIds: [eng.id],
            contactType: 'employee',
          },
          {
            orgId,
            name: 'Maya Lopez',
            email: 'maya@hrnexusai.local',
            department: 'People Ops',
            groupIds: [people.id],
            contactType: 'employee',
          },
          {
            orgId,
            name: 'Jordan Lee',
            email: 'jordan@hrnexusai.local',
            department: 'People Ops',
            groupIds: [people.id],
            contactType: 'employee',
          },
        ],
      });
    }
  }
}