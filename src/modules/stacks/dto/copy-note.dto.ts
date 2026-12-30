import { ApiProperty } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { COPY_NOTE_CODES, type CopyNoteCode } from '../core/copy-notes.core';

export const NOTED = '`notes` in the same order, each with a code.';

export class CopyNoteDto {
  @ApiProperty({
    enum: COPY_NOTE_CODES,
    enumName: 'CopyNoteCode',
    description: [
      'What it is about, whatever its words.',
      'What to know before saying yes: `public_address`: these get a public address in the copy too. `can_reach_original`: nothing separates the networks of the copy and the original. `shares_with_original`: it uses something together with the original, and can change its data. `used_by_anybody` and `used_by_who_signs_in`: who uses, through it, what the stack shares. `keys_of_original`: it holds keys of the original. `signs_in_to_original`: whoever signs in there signs in to the original until its address is set. `accounts_of_original`: people sign in with the accounts and passwords of the original. `not_anonymized`: names and addresses of people stay as they are. `secrets_in_copy`: secrets of the original can be read in it. `passwords_may_remain`: some passwords are not looked for in the copied files. `acts_outside`: it can send email, take payments and call other services with real data. `work_done_again`: work and messages that waited are processed a second time. `data_replaced`: what is in the copy now is removed first and does not come back. `unchecked_backup`: nobody can tell whether the backup fits. `empty_backup`: it holds no tables. `oldest_backup_may_go`: the new backup may push out the oldest one. `databases_reachable`: another application on the same server may reach them meanwhile. `way_out_despite_rule`: a job uses a port the cluster closes. `may_add_server`: a server may be added, and is paid for. `data_unreadable` and `data_may_be_unreadable`: what the original wrote with a key the copy does not have, or files Flui does not recognise. `original_slowed`: the original is slower, takes more room or does not answer for a moment. `not_one_moment`: the parts of the copy may not match. `original_stopped`: the original does not answer meanwhile. `may_last_longer`: it may stay stopped for longer. `place_not_kept`: it may wait for room to start again. `jobs_skipped`: scheduled jobs that fall meanwhile do not run.',
      'What to do or expect: `address_to_fill`: variables that wait for the new address. `init_steps_not_run` and `init_steps_run`: the steps under `init` of flui.yaml. `steps_skipped`: one of them does not run on this data. `pipelines_without_model`: they fail until they are given one. `secret_is_a_word`: files with an ordinary word that is a secret are not kept. `copy_may_stop`: it may end before it is whole. `files_may_lead_back`: a permanent copy is refused when its files hold an address or a password of the original. `image_must_be_public`, `image_by_name` and `image_servers_unknown`: what Flui cannot tell about an image on the other cluster.',
      'What the copy is like: `single_database`, `fixed_size`, `jobs_off`, `releases_off`, `no_backups`, `values_of_original`, `same_access_rules`, `starts_inside`, `no_public_address`, `asks_sign_in`, `network_closed`, `own_sign_in_off`, `certificate_limits`, `preview_values_left_out`, `exists_already` and `name_code`.',
      'What becomes of the data: `starts_empty`, `what_is_copied`, `left_out`, `messages_not_copied`, `broker_setup`, `from_backup`, `older_tables`, `size_unknown`, `original_untouched`, `kept_apart_until_ready`, `needs_room`, `way_out`, `links_to_original`, `anonymizing_declared`, `read_is_logged`, `cut_off`, `pull_request_code`, `starts_again` and `written_from_outside`.',
    ].join(' '),
  })
  @Sensitivity(Sensitivity.PUBLIC)
  code: CopyNoteCode;

  @ApiProperty({ description: 'The same words as in `notes`.' })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  message: string;
}
