import { PRIV } from '../model/builtin';
import type { User } from '../model/user';

export function isPlatformOwnerAccount(account: Pick<User, '_id' | 'hasPriv'>) {
    // Platform ownership follows the permanent account, independently of display name or workspace role.
    return account._id === 2 && account.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
}
