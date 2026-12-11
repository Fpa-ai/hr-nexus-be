import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import { SessionsService } from '../sessions/sessions.service';
import { ConversationsService } from './conversations.service';

const ORG = new Types.ObjectId().toString();
const SESSION = new Types.ObjectId().toString();
const EMPLOYEE = new Types.ObjectId().toString();
const CONTACT = new Types.ObjectId().toString();

function session(overrides: Record<string, unknown> = {}) {
  return {
    id: SESSION,
    orgId: ORG,
    type: 'one_on_one',
    status: 'ongoing',
    title: 'Check-in',
    goalPrompt: null,
    tone: null,
    welcomeMessage: 'Hi',
    participantTitle: null,
    // Real launched session: participantIds are Contact ids, assignedUserIds are User ids.
    participantIds: [CONTACT],
    assignedUserIds: [EMPLOYEE],
    topics: [
      { id: 't1', title: 'One', order: 1 },
      { id: 't2', title: 'Two', order: 2 },
    ],
    ...overrides,
  };
}

function makeService(sessionDoc: Record<string, unknown>, aiTurn?: Record<string, unknown>) {
  const sessionsService = {
    softActivateIfDue: jest.fn().mockResolvedValue(sessionDoc),
    acceptingResponses: jest.fn().mockReturnValue(true),
    notAcceptingReason: jest.fn().mockReturnValue(null),
    // Use the real rule rather than re-implementing it in the mock.
    isUserAssigned: SessionsService.prototype.isUserAssigned,
  };
  const convoDoc = {
    status: 'active',
    currentTopicIndex: 1,
    messages: [] as unknown[],
    topicSummaries: [{ topicId: 't1', text: 'Done one' }],
    responseId: null as unknown,
    save: jest.fn().mockResolvedValue(undefined),
    toObject() {
      return {
        _id: new Types.ObjectId(),
        orgId: new Types.ObjectId(ORG),
        sessionId: new Types.ObjectId(SESSION),
        userId: new Types.ObjectId(EMPLOYEE),
        status: this.status,
        currentTopicIndex: this.currentTopicIndex,
        messages: [],
        topicSummaries: this.topicSummaries,
        responseId: this.responseId,
      };
    },
  };
  const conversations = {
    findOne: jest.fn().mockResolvedValue(convoDoc),
    create: jest.fn().mockImplementation(async () => convoDoc),
  };
  const responsesService = {
    getMine: jest.fn().mockResolvedValue(null),
    submit: jest.fn().mockResolvedValue({ id: new Types.ObjectId().toString() }),
  };
  const ai = {
    welcomeDiscussionMessage: jest.fn().mockReturnValue('Welcome'),
    employeeDiscussionTurn: jest.fn().mockResolvedValue(
      aiTurn ?? {
        assistantMessage: 'Thanks!',
        topicComplete: true,
        topicSummary: 'Summary two',
        currentTopicIndex: 1,
        agendaComplete: true,
      },
    ),
  };
  const service = new ConversationsService(
    conversations as never,
    sessionsService as never,
    responsesService as never,
    ai as never,
  );
  return { service, responsesService, conversations, convoDoc };
}

const actor = { userId: EMPLOYEE, orgId: ORG };

describe('ConversationsService assignment gate', () => {
  it('lets an employee in via assignedUserIds even though participantIds hold Contact ids', async () => {
    const { service } = makeService(session());
    await expect(service.start(SESSION, actor)).resolves.toBeDefined();
  });

  it('still accepts legacy sessions that stored the User id in participantIds', async () => {
    const { service } = makeService(session({ assignedUserIds: [], participantIds: [EMPLOYEE] }));
    await expect(service.start(SESSION, actor)).resolves.toBeDefined();
  });

  it('rejects an employee who is in neither list', async () => {
    const { service } = makeService(session({ assignedUserIds: [], participantIds: [CONTACT] }));
    await expect(service.start(SESSION, actor)).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('ConversationsService.chat completion', () => {
  it('submits the response when the agenda completes and marks the conversation completed', async () => {
    const { service, responsesService, convoDoc } = makeService(session());

    const result = await service.chat(SESSION, actor, 'my answer');

    expect(responsesService.submit).toHaveBeenCalledTimes(1);
    const [sid, who, dto] = responsesService.submit.mock.calls[0];
    expect(sid).toBe(SESSION);
    expect(who).toEqual(actor);
    expect(dto.answers.map((a: { topicId: string }) => a.topicId).sort()).toEqual(['t1', 't2']);
    expect(convoDoc.status).toBe('completed');
    expect(result.agendaComplete).toBe(true);
    expect(result.response).not.toBeNull();
  });

  it('does not submit while topics remain', async () => {
    const { service, responsesService, convoDoc } = makeService(session(), {
      assistantMessage: 'Next topic?',
      topicComplete: true,
      topicSummary: 'Summary one',
      currentTopicIndex: 1,
      agendaComplete: false,
    });
    // Completing a NON-final topic (index 0 of 2) must not submit.
    convoDoc.currentTopicIndex = 0;
    convoDoc.topicSummaries = [];

    await service.chat(SESSION, actor, 'answer');

    expect(responsesService.submit).not.toHaveBeenCalled();
  });

  it('rejects chat for an unassigned employee', async () => {
    const { service } = makeService(session({ assignedUserIds: [], participantIds: [CONTACT] }));
    await expect(service.chat(SESSION, actor, 'hi')).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('ConversationsService.chat topic pacing', () => {
  function withIndex(
    idx: number,
    turn: Record<string, unknown>,
    topics?: Array<{ id: string; title: string; order: number }>,
  ) {
    const made = makeService(session(topics ? { topics } : {}), turn);
    made.convoDoc.currentTopicIndex = idx;
    made.convoDoc.topicSummaries = [];
    return made;
  }

  it('stays on topicIndex 0 when the turn needs a follow-up', async () => {
    const { service, convoDoc, responsesService } = withIndex(0, {
      assistantMessage: 'Can you give an example?',
      topicComplete: false,
      topicSummary: null,
      currentTopicIndex: 0,
      agendaComplete: false,
    });
    const result = await service.chat(SESSION, actor, 'idk');
    expect(convoDoc.currentTopicIndex).toBe(0);
    expect(result.currentTopicIndex).toBe(0);
    expect(result.topicComplete).toBe(false);
    expect(convoDoc.topicSummaries).toHaveLength(0);
    expect(responsesService.submit).not.toHaveBeenCalled();
  });

  it('advances 0 to 1 exactly once the topic is covered, recording the summary', async () => {
    const { service, convoDoc } = withIndex(0, {
      assistantMessage: 'Takeaway… next topic?',
      topicComplete: true,
      topicSummary: 'Summary one',
      currentTopicIndex: 1,
      agendaComplete: false,
    });
    const result = await service.chat(SESSION, actor, 'a detailed answer');
    expect(convoDoc.currentTopicIndex).toBe(1);
    expect(result.currentTopicIndex).toBe(1);
    expect(result.currentTopicTitle).toBe('Two');
    expect(convoDoc.topicSummaries).toEqual([{ topicId: 't1', text: 'Summary one' }]);
  });

  it('never jumps more than one topic even if the AI layer claims it did', async () => {
    const three = [
      { id: 't1', title: 'One', order: 1 },
      { id: 't2', title: 'Two', order: 2 },
      { id: 't3', title: 'Three', order: 3 },
    ];
    const { service, convoDoc } = withIndex(
      0,
      { assistantMessage: 'x', topicComplete: true, topicSummary: 's', currentTopicIndex: 2, agendaComplete: false },
      three,
    );
    await service.chat(SESSION, actor, 'answer');
    expect(convoDoc.currentTopicIndex).toBe(1);
  });

  it('ignores agendaComplete from the AI when the current topic is not the last', async () => {
    const { service, responsesService, convoDoc } = withIndex(0, {
      assistantMessage: 'bye',
      topicComplete: true,
      topicSummary: 's',
      currentTopicIndex: 1,
      agendaComplete: true,
    });
    const result = await service.chat(SESSION, actor, 'answer');
    expect(result.agendaComplete).toBe(false);
    expect(responsesService.submit).not.toHaveBeenCalled();
    expect(convoDoc.status).not.toBe('completed');
  });

  it('completing the final topic submits, completes, and keeps topicIndex in bounds', async () => {
    const { service, responsesService, convoDoc } = withIndex(1, {
      assistantMessage: 'Thanks, that covers everything.',
      topicComplete: true,
      topicSummary: 'Summary two',
      currentTopicIndex: 1,
      agendaComplete: true,
    });
    const result = await service.chat(SESSION, actor, 'final answer');
    expect(responsesService.submit).toHaveBeenCalledTimes(1);
    expect(convoDoc.status).toBe('completed');
    expect(convoDoc.currentTopicIndex).toBe(1);
    expect(result.agendaComplete).toBe(true);
  });

  it('a final-topic turn that is not yet covered does not complete', async () => {
    const { service, responsesService, convoDoc } = withIndex(1, {
      assistantMessage: 'More detail?',
      topicComplete: false,
      topicSummary: null,
      currentTopicIndex: 1,
      agendaComplete: true, // bogus: must be ignored
    });
    const result = await service.chat(SESSION, actor, 'ok');
    expect(result.agendaComplete).toBe(false);
    expect(responsesService.submit).not.toHaveBeenCalled();
    expect(convoDoc.currentTopicIndex).toBe(1);
  });

  it('rejects start and chat for a session with no topics', async () => {
    const { service } = makeService(session({ topics: [] }));
    await expect(service.start(SESSION, actor)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.chat(SESSION, actor, 'hi')).rejects.toBeInstanceOf(BadRequestException);
  });
});
