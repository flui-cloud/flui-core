import { SetMetadata } from '@nestjs/common';

export const OPEN_TO_LIMITED_KEY = 'iam:openToLimitedKey';

/**
 * A key limited to some projects or applications changes nothing in the
 * management sections. This marks the exceptions: a handler that checks the
 * application it acts on against the limits of the key, or that writes nothing.
 */
export const OpenToLimitedKey = () => SetMetadata(OPEN_TO_LIMITED_KEY, true);
