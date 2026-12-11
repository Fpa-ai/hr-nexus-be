import type { DraftMasterPromptInput, SessionType } from '@pulsefeedback/shared';
import { MASTER_PROMPT_MAX } from './campaign-session-ai';
import { EXTRA_DOMAINS } from './campaign-domains-extra';

/**
 * Built-in (non-LLM) Master Prompt and Step 1 name writer. It is only used when no AI model is
 * configured or the provider fails, and every result is flagged `source: 'heuristic'` so the UI says
 * so. It cannot understand language the way a model does, so it works from the user's own sentence and
 * a small set of domain profiles. A domain is chosen by how strongly the text matches it, and only
 * the matched domains contribute content; nothing is padded in from unrelated areas.
 */

export type Domain = {
  key: string;
  match: RegExp;
  /** Step 1 name, given the user's text (some domains narrow the name by a keyword). */
  name: (text: string) => string;
  audience: (scope: string | null) => string;
  goals: (scope: string | null) => string[];
  topics: string[];
  questions: string[];
  insights: string[];
};

const inOrg = (scope: string | null) => (scope ? `the ${scope} team` : 'the organization');

const BASE_DOMAINS: Domain[] = [
  {
    key: 'satisfaction',
    match: /satisf|engagement|disengag|morale|motivat|culture|belong/gi,
    name: () => 'Employee Satisfaction Pulse',
    audience: (s) => (s ? `${s} employees, including those who recently left or considered leaving` : 'Employees across the organization'),
    goals: (s) => [
      `Identify the main reasons satisfaction and engagement have changed in ${inOrg(s)}.`,
      'Understand how team leadership, workload, recognition and career development contribute.',
      'Separate department-specific problems from company-wide ones.',
      'Gauge how engagement connects to retention risk.',
    ],
    topics: ['Team management and leadership', 'Workload and work-life balance', 'Recognition and appreciation', 'Career development and growth', 'Team culture and belonging', 'Engagement and intent to stay'],
    questions: [
      'What has changed in your day-to-day work over the past year?',
      'When did you last feel proud of your work here, and what made that possible?',
      'What would most improve your motivation in the next quarter?',
      'How supported do you feel by your manager and team leadership?',
    ],
    insights: ['A ranked view of the factors driving dissatisfaction.', 'Concrete changes leaders can make, as suggested by employees.'],
  },
  {
    key: 'onboarding',
    match: /onboard|new hires?|new employees?|newly hired|new joiners?|joiners?|induction|first \d+ days|first (?:week|month|day)|orientation/gi,
    name: (t) => {
      const days = t.match(/first (\d+) days/i)?.[1];
      return days ? `First ${days} Days Employee Experience` : 'New Hire Onboarding Experience';
    },
    audience: () => 'Recently hired employees (and, if relevant, their managers or onboarding buddies)',
    goals: () => [
      "Evaluate the new-hire journey from offer acceptance through the first weeks in the role.",
      'Assess how well orientation and training prepare people for their actual responsibilities.',
      'Check that responsibilities and expectations were communicated clearly.',
      'Understand the support received from managers and onboarding buddies.',
      'Find the gaps and friction points in the onboarding process.',
    ],
    topics: ['Pre-boarding and first-day experience', 'Training and orientation effectiveness', 'Clarity of role, responsibilities and expectations', 'Manager and onboarding-buddy support', 'Access to tools, systems and information', 'Feeling welcomed and connected to the team'],
    questions: [
      'What was the most useful part of your first weeks, and what was missing?',
      'How clear were you on what was expected of you in your first month?',
      'Where did you have to work things out on your own that you expected help with?',
      'How well did the training prepare you for the work you do now?',
    ],
    insights: ['Specific gaps to fix in the onboarding process.', 'Whether new hires feel ready and supported by the end of onboarding.'],
  },
  {
    key: 'customer',
    match: /customers?|clients?|\busers?\b|\bapps?\b|application|mobile|website|checkout|app store|usability|bugs?\b|crash/gi,
    name: (t) => (/\bapps?\b|application|mobile/i.test(t) ? 'Mobile App Experience Review' : 'Customer Experience Review'),
    audience: () => 'Customers and active users of the product, including recently dissatisfied ones',
    goals: () => [
      'Understand where and why the customer experience falls short of expectations.',
      'Evaluate usability and navigation: what is hard to find, confusing or slow.',
      'Surface performance, reliability and bug issues customers hit most often.',
      'Learn how customers see support and which features they expect.',
      'Rank improvements by customer impact so product work can be prioritised.',
    ],
    topics: ['Overall customer experience and satisfaction', 'Usability and navigation', 'Performance, bugs and reliability', 'Customer support experience', 'Missing or expected features', 'Likelihood to keep using or recommend'],
    questions: [
      'Tell us about the last time you were frustrated using it. What happened?',
      'Which task do you find hardest to complete, and why?',
      'How have performance and reliability been for you recently?',
      'If you could change one thing first, what would it be?',
    ],
    insights: ['A prioritised list of fixes and improvements by customer impact.', 'The moments in the journey that drive dissatisfaction.'],
  },
  {
    key: 'leadership',
    match: /managers?|leadership|leaders?\b|supervis|mentor|transparen|communicat|give feedback|provide feedback|decision-making/gi,
    name: (t) => (/communicat/i.test(t) ? 'Manager Communication & Feedback' : 'Leadership Effectiveness Review'),
    audience: (s) => (s ? `${s} employees who report to managers, plus the managers themselves` : 'Employees who report to managers, plus the managers themselves'),
    goals: () => [
      'Assess how clearly and consistently managers communicate with their teams.',
      'Evaluate the quality, frequency and usefulness of the feedback employees receive.',
      'Understand how well managers support employee growth and development.',
      'Gauge trust in leadership decisions and transparency about them.',
    ],
    topics: ['Manager communication', 'Quality and frequency of feedback', 'Leadership and decision-making', 'Employee development and mentorship', 'Trust and transparency'],
    questions: [
      'How often do you get feedback from your manager, and how useful is it?',
      'Describe a time your manager communicated something well, or badly.',
      'How much do you trust the decisions made by your leadership, and why?',
      'What could your manager do to support your growth more?',
    ],
    insights: ['Where managers are strong and where they need coaching.', 'Specific behaviours employees want more or less of.'],
  },
  {
    key: 'burnout',
    match: /burn-?out|workload|overwork|stress|well-?being|work-life|overtime|fatigue|exhaust/gi,
    name: () => 'Employee Workload & Wellbeing',
    audience: (s) => (s ? `${s} employees` : 'Employees across teams, especially those with heavy workloads'),
    goals: (s) => [
      `Find out how widespread burnout and stress are in ${inOrg(s)}.`,
      'Identify the sources of excessive workload, pressure or poor work-life balance.',
      'Learn which warning signs people notice first and what support exists or is missing.',
      'Understand which changes would reduce pressure the most.',
    ],
    topics: ['Workload and capacity', 'Working hours and overtime', 'Stress and wellbeing', 'Work-life balance', 'Manager and peer support', 'Available wellbeing resources'],
    questions: [
      'How manageable has your workload been over the last month?',
      'What most often pushes you past a healthy workload?',
      'What support would help you most when pressure is high?',
      'How comfortable are you raising workload concerns?',
    ],
    insights: ['The main drivers of overload and where they concentrate.', 'Priority actions to protect employee wellbeing.'],
  },
  {
    key: 'training',
    match: /training|upskill|learning|course|workshop|curriculum|certification|l&d|skill/gi,
    name: (t) => (/technical/i.test(t) ? 'Technical Training Effectiveness' : 'Training Effectiveness Assessment'),
    audience: () => 'Employees who completed the training, and their managers',
    goals: () => [
      'Assess whether the training achieved its intended learning outcomes.',
      'Find out how much of it people apply in their daily work.',
      'Evaluate the content, format, pacing and trainers.',
      'Identify skill gaps the training does not cover.',
    ],
    topics: ['Relevance of content to the role', 'Quality of delivery and materials', 'Hands-on practice and application', 'Confidence after training', 'Follow-up support and reinforcement', 'Remaining skill gaps'],
    questions: [
      'What from the training have you used in your work since?',
      'Which parts were least useful or hardest to follow?',
      'How confident do you feel applying what you learned?',
      'What should we add or change in the next run?',
    ],
    insights: ['Which parts of the training deliver value and which do not.', 'Recommendations for improving content and delivery.'],
  },
  {
    key: 'product',
    match: /features?|roadmap|product|requirements?|prototype|launch|pricing|use cases?/gi,
    name: () => 'Product Feature Discovery',
    audience: () => 'Current and prospective users who would use the product or feature',
    goals: () => [
      'Discover the problems and jobs users need the product or feature to handle.',
      'Understand which requirements are essential versus nice to have.',
      'See how users work around the gaps today.',
      'Gather input to prioritise what to build first.',
    ],
    topics: ['User needs and use cases', 'Must-have and nice-to-have capabilities', 'Current workarounds', 'Expectations and success criteria', 'Priorities and trade-offs'],
    questions: [
      'Walk us through how you handle this today.',
      'What would a great solution let you do that you cannot now?',
      'Which capability could you not do without?',
      'What would make you stop using it?',
    ],
    insights: ['A prioritised list of requirements.', 'Evidence for which features to build first.'],
  },
  {
    key: 'retention',
    match: /retention|attrition|turnover|resign|quit|leaving|exit|stay\b/gi,
    name: () => 'Employee Retention Insights',
    audience: (s) => (s ? `${s} employees, plus recent leavers where available` : 'Current employees and recent leavers'),
    goals: (s) => [
      `Understand why people leave, or consider leaving, ${inOrg(s)}.`,
      'Find the factors that make people stay.',
      'Spot early warning signs and the groups at higher risk.',
      'Learn which changes would most improve retention.',
    ],
    topics: ['Reasons for leaving or staying', 'Career paths and growth', 'Compensation and benefits perception', 'Manager relationship', 'Culture and belonging', 'Alternatives people consider'],
    questions: [
      'What keeps you here today?',
      'What would make you consider leaving?',
      'What would you change first to make people stay?',
      'How clear is your path forward here?',
    ],
    insights: ['The top drivers of attrition and retention.', 'Targeted actions for at-risk groups.'],
  },
];

/** Specific profiles come first so they win ties against the broad ones. */
const DOMAINS: Domain[] = [...EXTRA_DOMAINS, ...BASE_DOMAINS];

const STOP = new Set(
  'a an the and or of to in on for with our we i us my their its is are was be been being that this these those it as at by from into about how why what which who whether if can could would should will do does did has have had more most also than then so such not no yes your you they them he she his her over under between across within any all some each every both many much very new'.split(
    ' ',
  ),
);

const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`);
const squash = (s: string) => s.trim().replace(/\s+/g, ' ');

function score(d: Domain, text: string): number {
  return (text.match(d.match) ?? []).length;
}

/** Domains the text matches, strongest first (ties keep list order). */
function rank(text: string): Domain[] {
  return DOMAINS.map((d, i) => ({ d, s: score(d, text), i }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.d);
}

/** "…in our engineering department…" → "Engineering". */
function audienceFrom(text: string): string | null {
  const m = text.match(
    /\b(?:in|across|within|for|among)\s+(?:our|the|my)?\s*([a-z][a-z &/-]{2,40}?)\s+(?:department|team|org|organi[sz]ation|division|function|group)\b/i,
  );
  const a = m?.[1]?.trim();
  return a && !/^(whole|entire|company|our)$/i.test(a) ? cap(a) : null;
}

/** The user's sentence without the "I want to understand…" lead-in, as a sentence. */
function objectiveSentence(description: string): string {
  const s = squash(description)
    .replace(/^(?:i|we)\s+(?:(?:really|would|do)\s+)?(?:want|need|would like|wish|aim|hope|plan)s?\s+to\s+/i, '')
    .replace(/^know(?= )/i, 'understand')
    .replace(/\s*\.*$/, '');
  const text = cap(s);
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** 2-4 distinctive words from the text, for a name when no domain matches. */
function keywordName(text: string): string {
  const seen = new Set<string>();
  // "…how people feel about the new parking arrangements…" → the subject follows the preposition.
  const subject = text.match(/\b(?:about|regarding|concerning|towards?|around|with)\s+(.+)/i)?.[1] ?? text;
  const words = (subject.toLowerCase().match(/[a-z][a-z-]{3,}/g) ?? []).filter((w) => {
    if (STOP.has(w) || /^(understand|evaluate|identify|improve|assess|measure|explore|reasons?|major|main|based|using|feedback|want|need|know|feel|think|people|staff|thoughts?|opinions?|arrangements?|current|currently|really|new|office|head)$/.test(w) || seen.has(w)) return false;
    seen.add(w);
    return true;
  });
  const picked = words.slice(0, 3).map(cap);
  return picked.length ? `${picked.join(' ')} Feedback` : 'Campaign Kickoff Conversation';
}

/** A short, specific Step 1 name from the user's own text. */
export function suggestStepTitle(text: string, sessionType: SessionType = 'survey', fallbackText = ''): string {
  // `text` is the user's own words (strongest signal). `fallbackText` (e.g. the whole Master Prompt)
  // is only consulted when the user's words match no domain.
  const top = rank(text)[0] ?? rank(fallbackText)[0];
  const name = top ? top.name(top === rank(text)[0] ? text : fallbackText) : keywordName(text || fallbackText);
  void sessionType; // names are the same for surveys and 1:1s
  return clip(name, 80);
}

// ---- Master Prompt -------------------------------------------------------------------------------

export function heuristicMasterPrompt(
  input: DraftMasterPromptInput,
  blocked: string[],
  sessionType: SessionType = 'survey',
): { masterPrompt: string; suggestedStepTitle: string } {
  const text = [input.description, input.objective, input.instruction].filter(Boolean).join(' ');
  const ranked = rank(text);
  const primary = ranked[0];
  // A second domain only contributes when it is clearly present too; one stray word (e.g. "dissatisfied"
  // in a customer request) must not drag in another domain's topics.
  const secondary = ranked.filter((d, i) => i > 0 && score(d, text) >= Math.max(2, score(ranked[0], text) / 2)).slice(0, 2);
  const scope = audienceFrom(text);
  const sentence = objectiveSentence(input.description);

  const keep = (items: string[]) =>
    items.filter((i) => !blocked.some((b) => b.trim() && i.toLowerCase().includes(b.trim().toLowerCase())));
  const bullets = (items: string[]) => keep(items).map((i) => `- ${i}`);
  const merge = (pick: (d: Domain) => string[], take: number, extra: number) => [
    ...(primary ? pick(primary).slice(0, take) : []),
    ...secondary.flatMap((d) => pick(d).slice(0, extra)),
  ];

  const audience =
    input.targetAudience?.trim() ||
    (primary ? primary.audience(scope) : scope ? `${scope} employees` : 'Not specified; employees or customers directly affected by the topic');

  const goals = primary
    ? merge((d) => d.goals(scope), 5, 1)
    : [
        `Establish what is currently happening with respect to: ${clip(sentence.replace(/[.!?]$/, ''), 160)}`,
        'Identify the factors people see as most responsible.',
        'Collect specific examples and suggested improvements from participants.',
      ];
  const topics = primary
    ? merge((d) => d.topics, 6, 2)
    : ['Current experience', 'Main challenges and their causes', 'What is working well', 'Suggested improvements'];
  const questions = primary
    ? merge((d) => d.questions, 4, 1)
    : [
        'What is your experience of this today?',
        'What are the biggest challenges, and what causes them?',
        'What is working well that we should keep?',
        'What one change would make the biggest difference?',
      ];
  const insights = primary
    ? merge((d) => d.insights, 2, 0)
    : ['The main factors behind the situation described.', 'Concrete, participant-suggested improvements.'];

  const lines = [
    `Objective: ${clip(sentence, 600)}`,
    '',
    'Research goals:',
    ...bullets([...new Set(goals)]),
    '',
    `Target audience: ${clip(audience, 300)}`,
    '',
    'Main topics to investigate:',
    ...bullets([...new Set(topics)]),
    '',
    'Key questions to explore:',
    ...bullets([...new Set(questions)]),
    '',
    'Desired insights:',
    ...bullets(insights),
    '',
    'Context and constraints:',
    '- Responses are confidential and reported in aggregate.',
    '- Step 1 of a linked sequence: explore broadly; later steps go deeper on what Step 1 reveals.',
    ...(input.instruction?.trim() ? [`- Additional emphasis requested: ${clip(squash(input.instruction), 300)}`] : []),
  ];
  return {
    masterPrompt: clip(lines.join('\n'), MASTER_PROMPT_MAX),
    suggestedStepTitle: suggestStepTitle(text, sessionType),
  };
}
