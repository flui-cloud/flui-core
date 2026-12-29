import {
  type CopyNote,
  type CopyNoteCode,
  wordsOf,
} from '../core/copy-notes.core';

/** What each code is said with. A note is of one of these, and only of that one. */
export const COPY_NOTE_WORDS: Record<CopyNoteCode, RegExp[]> = {
  accounts_of_original: [/with the accounts and passwords of the original\.$/],
  acts_outside: [
    /can send email, take payments and call any other outside service/,
    /^By their names, these settings are for such services/,
  ],
  address_to_fill: [/^These hold a public address of the original/],
  anonymizing_declared: [/^Flui knows that a step is declared as anonymizing/],
  asks_sign_in: [/^Because .* its addresses ask for a sign-in/],
  broker_setup: [/^What is set up in .* comes along when you may copy/],
  can_reach_original: [/nothing separates their networks/, /still reach each/],
  certificate_limits: [/asks for a certificate of its own on/],
  copy_may_stop: [
    /goes first, and the copy ends\.$/,
    /another server takes over meanwhile, the copy stops/,
    /the copy stops by itself and nothing of it is kept/,
  ],
  cut_off: [
    /reaches neither the internet nor/,
    /^Its code finds .* not answer/,
  ],
  data_may_be_unreadable: [
    /^The keys of the original are those it has today/,
    /^These are new in the copy too/,
    /whether the copy can use them shows only when it runs/,
  ],
  data_replaced: [/is removed first, and does not come back\.$/],
  data_unreadable: [/is new in the copy: what the original wrote with its own/],
  databases_reachable: [/may reach the databases of the copy that way/],
  empty_backup: [/held no tables, so this backup is empty/],
  exists_already: [/^There is an instance for this key already/],
  files_may_lead_back: [
    /a permanent copy is refused if an address or a password/,
  ],
  fixed_size: [/it runs a fixed number of them until/],
  from_backup: [
    /comes from the backup taken on/,
    /a new backup of it is taken/,
  ],
  image_by_name: [/^Flui knows an image of ".*" only by its name/],
  image_must_be_public: [/without an account, so make sure it is public/],
  image_servers_unknown: [/does not say which servers it runs on/],
  init_steps_not_run: [/`init` of flui\.yaml are not run/],
  init_steps_run: [/`init` of flui\.yaml are run once/],
  jobs_off: [/^The scheduled jobs of ".*" are copied switched off/],
  jobs_skipped: [/would run while they are stopped is skipped/, /^A run of /],
  kept_apart_until_ready: [/^Until the data is copied, prepared and checked/],
  keys_of_original: [
    /^The copy is given keys of the original, so/,
    /^The copy is given the .*: whoever reads the copy can read what/,
    /^The copy keeps the .*: whoever reads the copy can read what/,
  ],
  left_out: [
    /only the database ".*" is copied/,
    /^".*": Only the database .* is in this backup/,
    /a name that begins with a dot is kept/,
    /Its access rules are not copied, nor the connectors/,
    /nothing is written there\. Its accounts are not copied/,
    /of other accounts are not copied, nor made/,
    /The other access keys of the original, the rules, limits/,
    /^(".*": )?these buckets are not copied/,
    /nothing that opens the original opens the copy/,
    /they make passwords and certificates in other systems/,
    /inside, and what is in (it|them) is not copied/,
  ],
  links_to_original: [/links written in its pages still lead/],
  may_add_server: [/one may be added meanwhile, and it is paid for/],
  may_last_longer: [/^Two things can make it longer than 15 minutes/],
  messages_not_copied: [
    /^The messages of ".*" cannot be copied/,
    /these (topics|streams) are made without their messages/,
    /a compressed topic some messages were removed from/,
    /it is left without its messages, and the copy says which/,
  ],
  name_code: [/^Every name ends with a code Flui chooses/],
  needs_room: [
    /waits for up to \d+ minutes and is then given up\.$/,
    /this backup is opened (next to|on the cluster)/,
  ],
  network_closed: [/^Because .* its network is closed/],
  no_backups: [/^Backups are not copied/],
  no_public_address: [
    /^Applications from the catalog have no public address/,
    /^Reachable at a public address in the original, and at none/,
  ],
  not_anonymized: [/stays as it is in the original, names and addresses of/],
  not_one_moment: [
    /^What is set up in .* is as it is now\.$/,
    /^What is copied is not all of one moment/,
    /, and they may not match what its database says\. One/,
    /not all at the same moment/,
    /may not match what a database says of it/,
    /each stream as it is when its turn comes/,
  ],
  older_tables: [/are as they were then, and the code that runs/],
  oldest_backup_may_go: [/the oldest may go for it/],
  original_slowed: [
    /that server keeps every row that is changed or removed/,
    /are read slowly, 1 to 2 MB a second/,
    /may need up to as much again for the time it is read/,
    /it does not answer for a moment when the copy begins/,
    /a write may have to wait for a moment, and is refused/,
    /the original keeps the old versions of what is changed/,
    /What is written to the original meanwhile may take longer/,
  ],
  original_stopped: [
    /are then of one moment, because the original is stopped/,
    /are copied only with the original stopped\. When you do not say/,
  ],
  original_untouched: [
    /^Nothing is written in the original, and its applications go on/,
    /^Nothing is written in the original\. Its applications go on, unless/,
  ],
  own_sign_in_off: [/signs people in with Flui by itself, which does not/],
  passwords_may_remain: [
    /does not look for them in its files/,
    /cannot look in its files for all the passwords/,
    /A password in an ordinary variable is not looked for/,
  ],
  pipelines_without_model: [/^(".*": )?models are not copied/],
  place_not_kept: [/their place on the servers is free/],
  preview_values_left_out: [/^Said about its flui\.yaml/],
  public_address: [/^Reachable from the internet in the copy too/],
  pull_request_code: [/^It runs a pull request/],
  read_is_logged: [/keeps an audit log, it notes that its secrets were read/],
  releases_off: [/^A push does not release/],
  same_access_rules: [/^The new address has the access rules of the original/],
  secret_is_a_word: [
    /what is an ordinary word may be there for another reason/,
  ],
  secrets_in_copy: [
    /so a password or a key somebody typed into one is in the copy too/,
    /Whoever may use the copy can read them/,
  ],
  shares_with_original: [
    /together with the original: the same data, topics/,
    /Once the copy runs it uses .* together with the original/,
  ],
  signs_in_to_original: [/whoever signs in there signs in to the original/],
  single_database: [/^".*" is highly available in the original\. The copy/],
  size_unknown: [
    /how much it holds was not written down with this backup/,
    /there is more than Flui could count/,
  ],
  starts_again: [/^They start again, as they were, as soon as that is over/],
  starts_empty: [
    /^".*" (starts|has) .*unless you choose/,
    /^".*" starts? empty( unless|:)/,
    /is not copied, and starts empty\.$/,
    /keeps its data in memory only, so in the copy it starts empty/,
  ],
  starts_inside: [/^".*" starts reachable only from inside the cluster/],
  steps_skipped: [/^The step ".*" of ".*" will not run/],
  unchecked_backup: [/this database is left without data\.$/],
  used_by_anybody: [/^Anybody who opens it uses/],
  used_by_who_signs_in: [/whoever signs in and opens it uses/],
  values_of_original: [/^Taken from the original with the value it has when/],
  way_out: [/never get that way out\.$/],
  way_out_despite_rule: [/This job uses it all the same/],
  what_is_copied: [
    /^(".*": )?Of OpenSearch, /,
    /read once while the original runs, up to the last one/,
    /^(".*": )?Its databases, collections, documents and indexes are copied/,
    /^(".*": )?Of Meilisearch, /,
    /a version that was deleted stays deleted/,
    /^".*": it has 5 messages$/,
  ],
  work_done_again: [
    /so what waited there is done again/,
    /so the code of the copy may do it a second time/,
  ],
  written_from_outside: [/Whatever else writes in its databases, outside of/],
};

const codesFor = (message: string): string[] =>
  Object.entries(COPY_NOTE_WORDS).flatMap(([code, words]) =>
    words.some((w) => w.test(message)) ? [code] : [],
  );

interface Said {
  noted?: CopyNote[];
  notes?: string[];
  stop?: Said | null;
  realData?: Said | null;
}

/** Gives back what it was given, once each of its notes has the code of what it says. */
export function coded<T extends object>(said: T): T {
  const { noted, notes, stop, realData } = said as Said;
  expect((noted ?? []).map((n) => [n.message, [n.code]])).toEqual(
    (noted ?? []).map((n) => [n.message, codesFor(n.message)]),
  );
  if (notes) expect(notes).toEqual(noted?.map((n) => n.message));
  if (stop) coded(stop);
  if (realData) coded(realData);
  return said;
}

export const codedWords = (noted: CopyNote[]): string[] =>
  wordsOf(coded({ noted }).noted);

/** Whatever these methods answer has the right codes. */
export function codes<T extends object>(service: T, ...names: (keyof T)[]): T {
  for (const name of names) {
    const method = service[name] as (...args: unknown[]) => Promise<object>;
    service[name] = (async (...args: unknown[]) =>
      coded(await method.apply(service, args))) as T[keyof T];
  }
  return service;
}
