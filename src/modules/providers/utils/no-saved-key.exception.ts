import { NotFoundException } from '@nestjs/common';

/** No key was ever saved — told apart from one that is there and unreadable. */
export class NoSavedKeyException extends NotFoundException {}
