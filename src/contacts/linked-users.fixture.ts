import type { Model } from 'mongoose';
import type { UserDocument } from '../schemas/user.schema';

/** A User model stub with no accounts, for specs that do not exercise contact-to-user linking. */
export const noUsers = {
  find: () => ({ select: () => ({ lean: () => Promise.resolve([]) }) }),
} as unknown as Model<UserDocument>;
