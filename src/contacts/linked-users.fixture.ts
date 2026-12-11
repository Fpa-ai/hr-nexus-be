/** A user lookup stub with no accounts, for specs that do not exercise contact-to-user linking. */
export const noUsers = {
  find: () => ({ select: () => ({ lean: () => Promise.resolve([]) }) }),
};