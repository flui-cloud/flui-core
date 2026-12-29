/** One for each thing a note can say. A client may tell them apart by it, so none changes its meaning. */
export const COPY_NOTE_CODES = [
  'accounts_of_original',
  'acts_outside',
  'address_to_fill',
  'anonymizing_declared',
  'asks_sign_in',
  'broker_setup',
  'can_reach_original',
  'certificate_limits',
  'copy_may_stop',
  'cut_off',
  'data_may_be_unreadable',
  'data_replaced',
  'data_unreadable',
  'databases_reachable',
  'empty_backup',
  'exists_already',
  'files_may_lead_back',
  'fixed_size',
  'from_backup',
  'image_by_name',
  'image_must_be_public',
  'image_servers_unknown',
  'init_steps_not_run',
  'init_steps_run',
  'jobs_off',
  'jobs_skipped',
  'kept_apart_until_ready',
  'keys_of_original',
  'left_out',
  'links_to_original',
  'may_add_server',
  'may_last_longer',
  'messages_not_copied',
  'name_code',
  'needs_room',
  'network_closed',
  'no_backups',
  'no_public_address',
  'not_anonymized',
  'not_one_moment',
  'older_tables',
  'oldest_backup_may_go',
  'original_slowed',
  'original_stopped',
  'original_untouched',
  'own_sign_in_off',
  'passwords_may_remain',
  'pipelines_without_model',
  'place_not_kept',
  'preview_values_left_out',
  'public_address',
  'pull_request_code',
  'read_is_logged',
  'releases_off',
  'same_access_rules',
  'secret_is_a_word',
  'secrets_in_copy',
  'shares_with_original',
  'signs_in_to_original',
  'single_database',
  'size_unknown',
  'starts_again',
  'starts_empty',
  'starts_inside',
  'steps_skipped',
  'unchecked_backup',
  'used_by_anybody',
  'used_by_who_signs_in',
  'values_of_original',
  'way_out',
  'way_out_despite_rule',
  'what_is_copied',
  'work_done_again',
  'written_from_outside',
] as const;
export type CopyNoteCode = (typeof COPY_NOTE_CODES)[number];

export interface CopyNote {
  code: CopyNoteCode;
  message: string;
}

export const noteOf = (code: CopyNoteCode, message: string): CopyNote => ({
  code,
  message,
});

export const wordsOf = (noted: CopyNote[]): string[] =>
  noted.map(({ message }) => message);

/** The same notes twice: as they always were, and with the code of each. */
export const saidIn = (
  noted: CopyNote[],
): { notes: string[]; noted: CopyNote[] } => ({ notes: wordsOf(noted), noted });
