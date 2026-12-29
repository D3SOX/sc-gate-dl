import type { AccountFollowings } from './soundcloud';
import type { GateFollows } from './types';

/**
 * Adds one gate attempt to a job's record. [before] and [after] are the
 * account's followings read just before and after that attempt's gate, so
 * follows made between attempts never count as the gate's.
 */
export function addGateFollows(
	previous: GateFollows | null,
	before: AccountFollowings | null,
	after: AccountFollowings | null,
): GateFollows {
	const accountId = previous?.accountId ?? before?.accountId ?? null;
	const added =
		before && after?.accountId === before.accountId
			? [...after.ids].filter((id) => !before.ids.has(id))
			: null;
	const known =
		added !== null &&
		before?.accountId === accountId &&
		(!previous || previous.followed !== null);
	return {
		accountId,
		followed: known ? new Set([...(previous?.followed ?? []), ...added]) : null,
	};
}
