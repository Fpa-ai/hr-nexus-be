import { heuristicMasterPrompt, suggestStepTitle } from './campaign-session-heuristics';

/** Objective -> the Step 1 name it should produce. A spread of topics, not one domain. */
const CASES: [string, string][] = [
  ['I want to understand why employee satisfaction has decreased in our engineering department.', 'Employee Satisfaction Pulse'],
  ['Evaluate the onboarding experience of newly hired employees.', 'New Hire Onboarding Experience'],
  ['Understand why customers are dissatisfied with our mobile application.', 'Mobile App Experience Review'],
  ['Evaluate how effectively managers communicate with their teams and give feedback.', 'Manager Communication & Feedback'],
  ['Understand employee burnout and workload.', 'Employee Workload & Wellbeing'],
  ['Evaluate whether our technical training programme works.', 'Technical Training Effectiveness'],
  ['Decide which product features to build next.', 'Product Feature Discovery'],
  ['Improve employee retention and understand attrition.', 'Employee Retention Insights'],
  ['Measure how inclusive our workplace is and whether there is bias in promotions.', 'Diversity & Inclusion Pulse'],
  ['How is our hybrid work policy and return to office plan working for people?', 'Remote & Hybrid Work Experience'],
  ['Review how fair the annual performance review and appraisal process feels.', 'Performance Review Experience'],
  ['Prepare people for the upcoming reorganisation and restructuring.', 'Change Readiness Pulse'],
  ['Improve the candidate experience in our hiring process.', 'Candidate Experience Review'],
  ['Find out which internal software and IT support problems slow people down.', 'Workplace Technology Experience'],
  ['Understand how customers rate our customer support response time.', 'Customer Support Experience'],
  ['Collect feedback from attendees of our annual conference.', 'Event Feedback Review'],
  ['Understand why cross-functional teamwork breaks down between engineering and sales.', 'Team Collaboration Review'],
  ['Understand how clear career paths and promotion are for our staff.', 'Career Development Pulse'],
  ['Measure brand awareness and how the market sees us versus competitors.', 'Brand Perception Study'],
  ['Understand how students experience our evening courses.', 'Learner Experience Review'],
  ['Find out how people feel about parking and the cafeteria at head office.', 'Workplace Facilities Feedback'],
  ['Understand how our suppliers experience our payment process.', 'Partner Experience Review'],
  ['Check how well the all-hands meetings and company newsletter keep people informed.', 'Internal Communication Effectiveness'],
  ['Make sure people feel physically safe and can report hazards on the factory floor.', 'Workplace Safety & Wellbeing Check'],
];

describe('Step 1 names across many topics', () => {
  it.each(CASES)('%s', (objective, expected) => {
    expect(suggestStepTitle(objective, 'survey')).toBe(expected);
  });

  it('every name is short and none is a generic title', () => {
    for (const [objective] of CASES) {
      const name = suggestStepTitle(objective, 'survey');
      expect(name.split(' ').length).toBeLessThanOrEqual(7);
      expect(name).not.toMatch(/^(Feedback Survey|Employee Feedback|General Assessment|Initial Survey|Research Session)$/);
    }
  });

  it('uses words from the user’s text for a topic it has no profile for', () => {
    const name = suggestStepTitle('We want to know how people feel about the company chess tournament.', 'survey');
    expect(name).toMatch(/Chess|Tournament/);
  });

  it('the user’s own words win over generic topics listed in the Master Prompt', () => {
    // A customer-app prompt also mentions "team", "support" and "management" in places.
    const { masterPrompt } = heuristicMasterPrompt(
      { description: 'Understand why customers are dissatisfied with our mobile application.' },
      [],
    );
    const objectiveLine = masterPrompt.match(/^Objective:\s*(.+)$/m)![1];
    expect(suggestStepTitle(objectiveLine, 'survey', masterPrompt)).toBe('Mobile App Experience Review');
  });

  it('falls back to the Master Prompt only when the user’s words match nothing', () => {
    const name = suggestStepTitle('Help us out here.', 'survey', 'Research goals: evaluate customer support response time and resolution.');
    expect(name).toBe('Customer Support Experience');
  });
});
