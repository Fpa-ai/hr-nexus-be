import type { Prisma } from '@prisma/client';

export type StoredLinkedStep = {
  id: string;
  title: string;
  order: number;
  sessionId: string | null;
  aiDraftedAt?: string | null;
  aiDraftClaimedAt?: string | null;
};

export function parseLinkedSequence(raw: unknown): StoredLinkedStep[] {
  if (!Array.isArray(raw)) return [];
  return raw as StoredLinkedStep[];
}

export function linkedSequenceJson(
  steps: StoredLinkedStep[],
): Prisma.InputJsonValue {
  return steps as unknown as Prisma.InputJsonValue;
}

/** ISO strings in JSON; accept Date when reading legacy rows. */
export function stepDraftedAtIso(v: unknown): string | null {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string' && v) return v;
  return null;
}

export function findLinkedStep(
  steps: StoredLinkedStep[],
  stepId: string,
): StoredLinkedStep | undefined {
  return steps.find((s) => s.id === stepId);
}

/** Lowest-order step (Step 1). */
export function findFirstLinkedStep(
  steps: StoredLinkedStep[],
): StoredLinkedStep | undefined {
  if (steps.length === 0) return undefined;
  return steps.reduce((a, b) => (b.order < a.order ? b : a));
}

export function canClaimStep1Draft(
  step: StoredLinkedStep,
  nowMs: number,
  claimTtlMs: number,
): boolean {
  if (step.aiDraftedAt) return false;
  if (!step.aiDraftClaimedAt) return true;
  const claimedMs = Date.parse(step.aiDraftClaimedAt);
  if (!Number.isFinite(claimedMs)) return true;
  return claimedMs < nowMs - claimTtlMs;
}

export function patchLinkedStep(
  steps: StoredLinkedStep[],
  stepId: string,
  patch: Partial<StoredLinkedStep>,
): StoredLinkedStep[] {
  return steps.map((s) => (s.id === stepId ? { ...s, ...patch } : s));
}