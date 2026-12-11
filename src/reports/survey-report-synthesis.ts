import type {
  ReportTemplate,
  SessionReportTheme,
  SessionReportTopicFinding,
  SessionTopic,
} from '@pulsefeedback/shared';
import { redactPii } from '../common/pii-redaction.util';
import { findBlockedMention } from '../ai/topic-guardrail';

/** What the synthesizer is given: the survey definition plus every submitted answer, unattributed. */
export type SurveyReportContext = {
  title: string;
  goalPrompt: string | null;
  tone: string | null;
  engagementMetrics: string[];
  template: Pick<ReportTemplate, 'name' | 'kind'>;
  topics: SessionTopic[];
  invited: number;
  responded: number;
  /** answers[topicId] = the texts participants submitted (no user ids ever included). */
  answers: Record<string, string[]>;
  blockedTopics: string[];
};

export type SurveyReportContent = {
  executiveSummary: string;
  themes: SessionReportTheme[];
  topicFindings: SessionReportTopicFinding[];
  recommendedActions: string[];
};

const STOPWORDS = new Set(
  (
    'a an and are as at be been but by can could did do does for from had has have he her his how i if in into is it its ' +
    'just me more most my no not of on or our out so some than that the their them then there these they this to too up ' +
    'us very was we were what when which who will with would you your about also really like get got much many lot lots ' +
    'feel feels felt think thinks thought make makes made need needs want wants good well still even always often sometimes'
  ).split(/\s+/),
);

const MAX_HIGHLIGHTS = 3;
const MAX_HIGHLIGHT_LENGTH = 240;
const MAX_ANSWERS_PER_TOPIC = 200;

/** How many themes each template kind surfaces. */
export function themeLimitFor(kind: ReportTemplate['kind']): number {
  return kind === 'themes' ? 8 : 5;
}

function words(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}][\p{L}'-]{2,}/gu) ?? []).filter((w) => !STOPWORDS.has(w));
}

function titleCase(term: string): string {
  return term.charAt(0).toUpperCase() + term.slice(1);
}

function truncate(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

/** Cleaned, redacted answer text — what every later step works from. */
export function cleanAnswers(raw: string[] | undefined): string[] {
  return (raw ?? [])
    .map((a) => redactPii(String(a ?? '')).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, MAX_ANSWERS_PER_TOPIC);
}

/** Terms ranked by how many distinct answers contain them (ties alphabetical). */
function rankTerms(answers: string[], minAnswers: number): Array<{ term: string; mentions: number }> {
  const counts = new Map<string, number>();
  for (const a of answers) {
    for (const w of new Set(words(a))) counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, n]) => n >= minAnswers)
    .map(([term, mentions]) => ({ term, mentions }))
    .sort((a, b) => b.mentions - a.mentions || a.term.localeCompare(b.term));
}

/** Deterministic synthesis used when no model is configured (and as the safe fallback). */
export function heuristicSurveyReport(ctx: SurveyReportContext): SurveyReportContent {
  const percent = ctx.invited > 0 ? Math.min(100, Math.round((ctx.responded / ctx.invited) * 100)) : 0;
  const allAnswers = Object.values(ctx.answers).flatMap((a) => cleanAnswers(a));
  const minAnswers = ctx.responded >= 3 ? 2 : 1;

  const themes: SessionReportTheme[] = rankTerms(allAnswers, minAnswers)
    .slice(0, themeLimitFor(ctx.template.kind))
    .map(({ term, mentions }) => ({
      title: titleCase(term),
      summary: `Raised in ${mentions} of ${allAnswers.length} answers.`,
      mentions,
    }));

  const topicFindings: SessionReportTopicFinding[] = ctx.topics.map((topic) => {
    const answers = cleanAnswers(ctx.answers[topic.id]);
    const top = rankTerms(answers, answers.length >= 3 ? 2 : 1)
      .slice(0, 3)
      .map((t) => t.term);
    const highlights = [...answers]
      .sort((a, b) => b.length - a.length)
      .slice(0, MAX_HIGHLIGHTS)
      .map((a) => truncate(a, MAX_HIGHLIGHT_LENGTH));
    return {
      topicId: topic.id,
      title: topic.title,
      responseCount: answers.length,
      summary: answers.length
        ? `${answers.length} ${answers.length === 1 ? 'response' : 'responses'}${
            top.length ? `; most mentioned: ${top.join(', ')}` : ''
          }.`
        : 'No responses to this question.',
      highlights,
    };
  });

  const themeNames = themes.slice(0, 3).map((t) => t.title.toLowerCase());
  const executiveSummary = [
    `${ctx.responded} of ${ctx.invited || ctx.responded} invited participants (${percent}%) responded to "${ctx.title}".`,
    ctx.goalPrompt ? `Survey goal: ${truncate(ctx.goalPrompt, 200)}` : null,
    themeNames.length
      ? `The most frequent themes were ${themeNames.join(', ')}.`
      : 'There were too few answers to identify recurring themes.',
    `Findings follow the "${ctx.template.name}" report template.`,
  ]
    .filter(Boolean)
    .join(' ');

  const recommendedActions: string[] = themes
    .slice(0, 3)
    .map((t) => `Review the responses mentioning "${t.title.toLowerCase()}" and agree an owner and next step.`);
  if (percent < 60) {
    recommendedActions.push('Follow up with people who have not responded — participation is below 60%.');
  }
  recommendedActions.push('Share a summary of these findings with participants and track the follow-up actions.');

  return { executiveSummary, themes, topicFindings, recommendedActions };
}

/**
 * Drops any text that names a blocked subject, so a report can never surface one (the org/session
 * guardrail list applies to reports too). Counts are kept honest: a topic keeps its response count.
 */
export function sanitizeReportContent(
  content: SurveyReportContent,
  blocked: readonly string[],
): SurveyReportContent {
  if (!blocked.length) return content;
  const clean = (t: string) => !findBlockedMention(t, blocked);
  return {
    executiveSummary: clean(content.executiveSummary)
      ? content.executiveSummary
      : 'Findings are summarised below; some content was withheld by this organization’s blocked-topics guardrail.',
    themes: content.themes.filter((t) => clean(t.title) && clean(t.summary)),
    topicFindings: content.topicFindings.map((f) => ({
      ...f,
      title: clean(f.title) ? f.title : 'Withheld topic',
      summary: clean(f.summary) ? f.summary : `${f.responseCount} responses.`,
      highlights: f.highlights.filter(clean),
    })),
    recommendedActions: content.recommendedActions.filter(clean),
  };
}

/** Coerces untrusted model JSON into the report shape, or null when it isn't usable. */
export function parseReportContent(raw: unknown, ctx: SurveyReportContext): SurveyReportContent | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === 'string' ? truncate(v, max) : '');
  const strList = (v: unknown, max: number, n: number) =>
    Array.isArray(v) ? v.map((x) => str(x, max)).filter(Boolean).slice(0, n) : [];

  const executiveSummary = str(r.executiveSummary, 1500);
  if (!executiveSummary) return null;

  const themes: SessionReportTheme[] = Array.isArray(r.themes)
    ? (r.themes as Array<Record<string, unknown>>)
        .map((t) => ({
          title: str(t?.title, 80),
          summary: str(t?.summary, 400),
          mentions: Math.max(0, Math.min(ctx.responded, Math.round(Number(t?.mentions) || 0))),
        }))
        .filter((t) => t.title)
        .slice(0, themeLimitFor(ctx.template.kind))
    : [];

  // Topic findings are anchored to the real topics so the model can't invent or drop questions.
  const byId = new Map<string, Record<string, unknown>>();
  if (Array.isArray(r.topicFindings)) {
    for (const f of r.topicFindings as Array<Record<string, unknown>>) {
      if (f && typeof f.topicId === 'string') byId.set(f.topicId, f);
    }
  }
  const topicFindings: SessionReportTopicFinding[] = ctx.topics.map((topic) => {
    const f = byId.get(topic.id);
    const count = cleanAnswers(ctx.answers[topic.id]).length;
    return {
      topicId: topic.id,
      title: topic.title,
      responseCount: count,
      summary: str(f?.summary, 500) || (count ? `${count} responses.` : 'No responses to this question.'),
      highlights: strList(f?.highlights, MAX_HIGHLIGHT_LENGTH, MAX_HIGHLIGHTS).map((h) => redactPii(h)),
    };
  });

  return {
    executiveSummary,
    themes,
    topicFindings,
    recommendedActions: strList(r.recommendedActions, 300, 8),
  };
}
