/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { SortResults } from '@elastic/elasticsearch/lib/api/types';
import { EntityType } from '../../../../../../common/entity_analytics/types';
import { createPageStepTimings } from '../instrumentation/page_step_timings';
import { createResolutionAliasPageReader } from './resolution_alias_pages';
import type { ResolutionAliasPage } from './resolution_alias_pages';

interface AliasRead {
  aliases: Array<[id: string, target: string]>;
  nextSearchAfter?: SortResults;
}

describe('createResolutionAliasPageReader', () => {
  const listEntityRiskInputs = jest.fn();

  const mockReads = (reads: AliasRead[]) => {
    reads.forEach(({ aliases, nextSearchAfter }) =>
      listEntityRiskInputs.mockResolvedValueOnce({
        entities: aliases.map(([id, target]) => ({
          entity: { id, relationships: { resolution: { resolved_to: target } } },
        })),
        nextSearchAfter,
      })
    );
  };

  const readAllPages = async (readSize: number) => {
    const reader = createResolutionAliasPageReader({
      crudClient: { listEntityRiskInputs },
      entityType: EntityType.host,
      readSize,
      pageTimings: createPageStepTimings(),
    });
    const pages: ResolutionAliasPage[] = [];
    for (let page = await reader.readNextPage(); page; page = await reader.readNextPage()) {
      pages.push(page);
    }
    return pages;
  };

  const describePages = (pages: ResolutionAliasPage[]) =>
    pages.map(({ targetIds, aliasEntities }) => ({
      targetIds,
      aliasIds: [...aliasEntities.keys()],
    }));

  beforeEach(() => {
    listEntityRiskInputs.mockReset();
  });

  it('carries the last group of a read into the next page and reads each alias once', async () => {
    mockReads([
      {
        aliases: [
          ['a1', 't1'],
          ['a2', 't2'],
          ['a3', 't2'],
        ],
        nextSearchAfter: ['t2', 'a3'],
      },
      {
        aliases: [
          ['a4', 't2'],
          ['a5', 't3'],
          ['a6', 't4'],
        ],
        nextSearchAfter: ['t4', 'a6'],
      },
      { aliases: [['a7', 't4']], nextSearchAfter: ['t4', 'a7'] },
      { aliases: [] },
    ]);

    const pages = await readAllPages(3);

    expect(describePages(pages)).toEqual([
      { targetIds: ['t1'], aliasIds: ['a1'] },
      { targetIds: ['t2', 't3'], aliasIds: ['a2', 'a3', 'a4', 'a5'] },
      { targetIds: ['t4'], aliasIds: ['a6', 'a7'] },
    ]);
    expect(pages.every((page) => page.targetIds.length <= 3)).toBe(true);
    expect(listEntityRiskInputs.mock.calls.map(([{ searchAfter }]) => searchAfter)).toEqual([
      undefined,
      ['t2', 'a3'],
      ['t4', 'a6'],
      ['t4', 'a7'],
    ]);
    expect(listEntityRiskInputs.mock.calls[0][0]).toMatchObject({
      size: 3,
      sort: [{ 'entity.relationships.resolution.resolved_to': 'asc' }, { 'entity.id': 'asc' }],
    });
  });

  it('reads a group larger than one read to its end and gives it a page of its own', async () => {
    mockReads([
      {
        aliases: [
          ['g1', 'big'],
          ['g2', 'big'],
          ['g3', 'big'],
        ],
        nextSearchAfter: ['big', 'g3'],
      },
      {
        aliases: [
          ['g4', 'big'],
          ['g5', 'big'],
          ['g6', 'big'],
        ],
        nextSearchAfter: ['big', 'g6'],
      },
      {
        aliases: [
          ['g7', 'big'],
          ['h1', 'next-1'],
          ['k1', 'next-2'],
        ],
        nextSearchAfter: ['next-2', 'k1'],
      },
      { aliases: [] },
    ]);

    const pages = await readAllPages(3);

    expect(describePages(pages)).toEqual([
      { targetIds: ['big'], aliasIds: ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7'] },
      { targetIds: ['next-1'], aliasIds: ['h1'] },
      { targetIds: ['next-2'], aliasIds: ['k1'] },
    ]);
  });

  it('keeps reading after hits that returned no entity and passes the cursor through as it is', async () => {
    const cursorOfDroppedHit = ['t0', null];
    mockReads([
      { aliases: [], nextSearchAfter: cursorOfDroppedHit },
      { aliases: [['a1', 't1']], nextSearchAfter: ['t1', 'a1'] },
      { aliases: [] },
    ]);

    const pages = await readAllPages(3);

    expect(describePages(pages)).toEqual([{ targetIds: ['t1'], aliasIds: ['a1'] }]);
    expect(listEntityRiskInputs.mock.calls[1][0].searchAfter).toEqual(cursorOfDroppedHit);
  });

  it('fails instead of reading the same page again when the cursor does not advance', async () => {
    mockReads([
      { aliases: [['a1', 't1']], nextSearchAfter: ['t1', 'a1'] },
      { aliases: [['a1', 't1']], nextSearchAfter: ['t1', 'a1'] },
    ]);

    await expect(readAllPages(3)).rejects.toThrow('same searchAfter cursor twice');
  });
});
