/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { readBaseCreationDocs } from './base_creation_docs';
import {
  CREATION_FIRST_SEEN,
  CREATION_LAST_SEEN,
  inStoreRow,
  notInStoreRowWithCreation,
} from './base_score_rows.mock';

const FIELDS = ['host.id', 'host.name', 'user.name'] as const;

describe('readBaseCreationDocs', () => {
  it('reads the values of an entity missing from the store with the timestamps of its alerts, leaving out empty values', () => {
    const docs = readBaseCreationDocs(
      [
        notInStoreRowWithCreation('user:alice@h1@local', FIELDS, {
          values: { 'user.name': 'alice', 'host.id': 'h1', 'host.name': '' },
        }),
      ],
      FIELDS
    );

    expect(docs.get('user:alice@h1@local')).toStrictEqual({
      source: { '@timestamp': CREATION_LAST_SEEN, 'user.name': 'alice', 'host.id': 'h1' },
      firstSeen: CREATION_FIRST_SEEN,
    });
  });

  it('ignores the creation cells of an entity found in the store', () => {
    const row = [
      ...inStoreRow('user:alice@h1@local'),
      CREATION_FIRST_SEEN,
      CREATION_LAST_SEEN,
      'h1',
      null,
      'alice',
    ];

    expect(readBaseCreationDocs([row], FIELDS).size).toBe(0);
  });

  it('returns nothing for an entity whose alerts all failed', () => {
    const docs = readBaseCreationDocs(
      [notInStoreRowWithCreation('host:h1', FIELDS, { firstSeen: null, lastSeen: null })],
      FIELDS
    );

    expect(docs.size).toBe(0);
  });

  it('flags an entity whose latest alert holds several values in a field instead of picking one', () => {
    const docs = readBaseCreationDocs(
      [
        notInStoreRowWithCreation('host:h1', FIELDS, {
          values: { 'host.id': ['h1', 'h0'], 'host.name': 'name' },
        }),
        notInStoreRowWithCreation('host:h2', FIELDS, { values: { 'host.id': 'h2' } }),
      ],
      FIELDS
    );

    expect(docs.get('host:h1')).toBe('multi_valued');
    expect(docs.get('host:h2')).toMatchObject({ source: { 'host.id': 'h2' } });
  });
});
