import 'reflect-metadata';
import { SWAGGER_MODEL_PROPERTIES } from '../../mask/utils/swagger-metadata.util';
import { CopyNoteDto } from '../dto/copy-note.dto';
import { COPY_NOTE_WORDS, coded } from '../testing/copy-note-words';
import { COPY_NOTE_CODES, noteOf, saidIn } from './copy-notes.core';

describe('the codes of the notes of a copy', () => {
  it('are each said with words of their own, and explained to whoever reads them', () => {
    expect(new Set(COPY_NOTE_CODES).size).toBe(COPY_NOTE_CODES.length);
    expect(Object.keys(COPY_NOTE_WORDS).sort()).toEqual(
      [...COPY_NOTE_CODES].sort(),
    );
    const { description } = Reflect.getMetadata(
      SWAGGER_MODEL_PROPERTIES,
      CopyNoteDto.prototype,
      'code',
    ) as { description: string };
    const explained = [...description.matchAll(/`([a-z_]+)`/g)].map(
      (m) => m[1],
    );
    expect(COPY_NOTE_CODES.filter((c) => !explained.includes(c))).toEqual([]);
  });

  it('go beside the words, which stay as they were', () => {
    const noted = [noteOf('jobs_off', 'Off.'), noteOf('name_code', 'Named.')];
    expect(saidIn(noted)).toEqual({ notes: ['Off.', 'Named.'], noted });
  });

  it('are looked at in the tests, in the order of the words', () => {
    const words = 'It runs a pull request. Go on.';
    const right = noteOf('pull_request_code', words);
    expect(coded(saidIn([right])).notes).toEqual([words]);
    expect(() => coded({ noted: [noteOf('cut_off', words)] })).toThrow();
    expect(() => coded({ noted: [right], notes: [] })).toThrow();
    expect(() =>
      coded({ stop: { noted: [noteOf('cut_off', words)] } }),
    ).toThrow();
  });
});
