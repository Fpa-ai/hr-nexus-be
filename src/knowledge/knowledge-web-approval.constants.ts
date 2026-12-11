import type { WebApprovalType } from '@pulsefeedback/shared';

export const WEB_APPROVAL_TYPES: WebApprovalType[] = ['exact_url', 'domain'];
export const WEB_APPROVAL_STATUSES = ['active', 'revoked'] as const;