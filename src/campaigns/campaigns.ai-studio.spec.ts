import { Model, Types } from 'mongoose';
import { AiService } from '../ai/ai.service';
import { CampaignDocument, SessionDocument } from '../schemas/session.schema';
import { SessionTemplateDocument } from '../schemas/session-template.schema';
import { CampaignsService } from './campaigns.service';

const ORG_ID = new Types.ObjectId().toString();

function makeService() {
  const ai = {
    draftMasterPrompt: jest.fn().mockResolvedValue({ masterPrompt: 'mp', source: 'heuristic' }),
  };
  const service = new CampaignsService(
    {} as unknown as Model<CampaignDocument>,
    {} as unknown as Model<SessionDocument>,
    {} as unknown as Model<SessionTemplateDocument>,
    ai as unknown as AiService,
  );
  return { service, ai };
}

describe('CampaignsService.draftMasterPrompt', () => {
  it('scopes the AI call by the caller org and role, never anything from the body', async () => {
    const { service, ai } = makeService();
    const out = await service.draftMasterPrompt(
      { orgId: ORG_ID, roleId: 'role-9' },
      { description: 'd', sessionType: 'survey' },
    );
    expect(out.masterPrompt).toBe('mp');
    expect(ai.draftMasterPrompt).toHaveBeenCalledWith({ description: 'd', sessionType: 'survey' }, ORG_ID, 'role-9');
  });

  it('passes a null role when the caller has none', async () => {
    const { service, ai } = makeService();
    await service.draftMasterPrompt({ orgId: ORG_ID }, { description: 'd' });
    expect(ai.draftMasterPrompt.mock.calls[0].slice(1)).toEqual([ORG_ID, null]);
  });
});
