import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import {
  InvalidSearchQueryError,
  MAX_SEARCH_QUERY_LENGTH,
  TOKENIZER_VERSION,
  buildBucketFtsMatchQuery,
  buildFtsMatchQuery,
  buildSnippet,
  matchTextWithParsedQuery,
  matchesExcludedClauses,
  parseSearchQuery,
  tokenizeForIndex,
} from '../src/server/query/tokenizer.ts'

test('tokenizeForIndex segments CJK words, adds bigrams, and splits ASCII identifiers', () => {
  const cjk = tokenizeForIndex('这里有一个数据库查询优化方案')
  const tokens = cjk.split(' ')
  assert.ok(tokens.includes('数据'))
  assert.ok(tokens.includes('库'))
  assert.ok(tokens.includes('据库'))
  assert.ok(tokens.includes('查询'))

  const republic = tokenizeForIndex('中华人民共和国')
  const rTokens = republic.split(' ')
  assert.ok(rTokens.includes('共和国'))
  assert.ok(rTokens.includes('共和'))
  assert.ok(rTokens.includes('和国'))
  assert.ok(rTokens.includes('华人'))

  const ident = tokenizeForIndex('Session_Manager and Foo_Bar-Baz!')
  const iTokens = ident.split(' ')
  assert.ok(iTokens.includes('session_manager'))
  assert.ok(iTokens.includes('session'))
  assert.ok(iTokens.includes('manager'))
  assert.ok(iTokens.includes('foo_bar'))
  assert.ok(iTokens.includes('foo'))
  assert.ok(iTokens.includes('bar'))
  assert.ok(iTokens.includes('baz'))

  const cleaned = tokenizeForIndex('hello\0\u0007world')
  assert.ok(!cleaned.includes('\0'))
  assert.deepEqual(cleaned.split(' '), ['hello', 'world'])
  assert.equal(tokenizeForIndex('   !!!---   '), '')
})

test('parseSearchQuery validates invalid inputs and prevents FTS5 injection', () => {
  for (const bad of [
    '',
    '   \t\n ',
    'abc\0def',
    '!!!',
    '""',
    'a'.repeat(MAX_SEARCH_QUERY_LENGTH + 1),
  ]) {
    assert.throws(
      () => parseSearchQuery(bad),
      (error: unknown) =>
        error instanceof SessionQueryError &&
        error.code === 'SESSION_QUERY_INVALID_QUERY',
    )
  }

  const singleHan = parseSearchQuery('删')
  assert.equal(singleHan.ftsMatch, '"删"*')
  assert.deepEqual(singleHan.displayTerms, ['删'])

  const phraseAndTerm = parseSearchQuery('  "foo bar"   数据库  FOO  ')
  assert.equal(
    phraseAndTerm.ftsMatch,
    '"foo bar" AND "数据" AND "库"* AND "foo"',
  )
  assert.deepEqual(phraseAndTerm.displayTerms, ['foo bar', '数据', '库', 'FOO'])

  const injected = parseSearchQuery('title_tokens:secret OR NOT "unclosed')
  assert.equal(
    injected.ftsMatch,
    '"title_tokens:secret" OR ("not" AND "unclosed")',
  )

  // Verify FTS5 accepts every generated expression and matches expected rows.
  const db = new DatabaseSync(':memory:')
  db.exec(
    "CREATE VIRTUAL TABLE docs USING fts5(title_tokens, body_tokens, tokenize = 'unicode61 remove_diacritics 2')",
  )
  db.prepare('INSERT INTO docs VALUES (?, ?)').run(
    tokenizeForIndex('删除历史会话'),
    tokenizeForIndex('foo bar title_tokens:secret or not unclosed 数据库'),
  )
  for (const q of [
    '删',
    '据库',
    '"foo bar"',
    'title_tokens:secret OR NOT "unclosed',
  ]) {
    const parsed = parseSearchQuery(q)
    const rows = db
      .prepare('SELECT * FROM docs WHERE docs MATCH ?')
      .all(parsed.ftsMatch)
    assert.equal(rows.length, 1, `expected match for query: ${q}`)
  }
  db.close()
})

test('buildSnippet preserves raw wording, bounds code points, and classifies matchField', () => {
  const bodyOnly = buildSnippet(
    'First   line\n\nwith   数据库查询   inside a longer paragraph.',
    'Unrelated Title',
    ['数据', '库'],
    240,
  )
  assert.equal(bodyOnly.matchField, 'body')
  assert.equal(
    bodyOnly.snippet,
    'First line with 数据库查询 inside a longer paragraph.',
  )

  const titleOnly = buildSnippet(
    'Body does not contain the keyword at all.',
    '数据库清理计划',
    ['数据', '库'],
    240,
  )
  assert.equal(titleOnly.matchField, 'title')
  assert.ok(titleOnly.snippet.startsWith('[数据库清理计划] — '))

  const titleNoBody = buildSnippet('', '数据库清理计划', ['清理'], 240)
  assert.equal(titleNoBody.matchField, 'title')
  assert.equal(titleNoBody.snippet, '数据库清理计划')

  const both = buildSnippet('包含数据库正文', '数据库标题', ['数据'], 240)
  assert.equal(both.matchField, 'both')

  // Code-point truncation with surrogate-pair emojis and long prefix/suffix.
  const longText = `${'🚀'.repeat(40)} prefix targetKeyword suffix ${'🎉'.repeat(40)}`
  const windowed = buildSnippet(longText, 'Other', ['targetKeyword'], 30)
  assert.ok(Array.from(windowed.snippet).length <= 30)
  assert.ok(windowed.snippet.includes('targetKeyword'))
  assert.ok(windowed.snippet.startsWith('…'))
  assert.ok(windowed.snippet.endsWith('…'))
})

test('TOKENIZER_VERSION, buildBucketFtsMatchQuery, and matchTextWithParsedQuery work with 4-bucket FTS5', () => {
  assert.equal(TOKENIZER_VERSION, 'zh-v1-unicode61')

  const parsed = parseSearchQuery('数据库 "foo bar" 优')
  assert.equal(buildFtsMatchQuery(parsed), parsed.ftsMatch)

  const singleCol = buildBucketFtsMatchQuery(parsed, ['title_tokens'])
  assert.equal(
    singleCol,
    'title_tokens : "数据" AND title_tokens : "库"* AND title_tokens : "foo bar" AND title_tokens : "优"*',
  )

  const multiCol = buildBucketFtsMatchQuery(parsed, [
    'title_tokens',
    'tool_call_tokens',
  ])
  assert.equal(
    multiCol,
    '{title_tokens tool_call_tokens} : "数据" AND {title_tokens tool_call_tokens} : "库"* AND {title_tokens tool_call_tokens} : "foo bar" AND {title_tokens tool_call_tokens} : "优"*',
  )

  const allCols = buildBucketFtsMatchQuery(parsed, [
    'title_tokens',
    'message_tokens',
    'tool_call_tokens',
    'tool_result_tokens',
  ])
  assert.equal(allCols, parsed.ftsMatch)

  assert.throws(
    () => buildBucketFtsMatchQuery(parsed, []),
    (error: unknown) => error instanceof InvalidSearchQueryError,
  )
  assert.throws(
    () => buildBucketFtsMatchQuery(parsed, ['not_a_column' as 'title_tokens']),
    (error: unknown) => error instanceof InvalidSearchQueryError,
  )

  const db = new DatabaseSync(':memory:')
  db.exec(
    "CREATE VIRTUAL TABLE bfts USING fts5(title_tokens, message_tokens, tool_call_tokens, tool_result_tokens, content='', contentless_delete=1, tokenize = 'unicode61 remove_diacritics 2')",
  )
  db.prepare(
    'INSERT INTO bfts(rowid, title_tokens, message_tokens, tool_call_tokens, tool_result_tokens) VALUES (?, ?, ?, ?, ?)',
  ).run(
    1,
    tokenizeForIndex('Alpha标题'),
    tokenizeForIndex('Beta消息内容 数据库优化'),
    tokenizeForIndex('GammaTool read_file'),
    tokenizeForIndex('DeltaResult ENOENT'),
  )

  const alphaTitle = buildBucketFtsMatchQuery(parseSearchQuery('Alpha'), [
    'title_tokens',
  ])
  assert.equal(
    db.prepare('SELECT rowid FROM bfts WHERE bfts MATCH ?').all(alphaTitle)
      .length,
    1,
  )
  const alphaMessage = buildBucketFtsMatchQuery(parseSearchQuery('Alpha'), [
    'message_tokens',
  ])
  assert.equal(
    db.prepare('SELECT rowid FROM bfts WHERE bfts MATCH ?').all(alphaMessage)
      .length,
    0,
  )
  const gammaOrTitle = buildBucketFtsMatchQuery(parseSearchQuery('GammaTool'), [
    'title_tokens',
    'tool_call_tokens',
  ])
  assert.equal(
    db.prepare('SELECT rowid FROM bfts WHERE bfts MATCH ?').all(gammaOrTitle)
      .length,
    1,
  )
  db.close()

  assert.equal(
    matchTextWithParsedQuery(
      '优化数据库查询性能',
      parseSearchQuery('据库 性能'),
    ),
    true,
  )
  assert.equal(
    matchTextWithParsedQuery(
      '调用 Session_Manager 工具',
      parseSearchQuery('session manager'),
    ),
    true,
  )
  assert.equal(
    matchTextWithParsedQuery(
      'running foo   bar baz',
      parseSearchQuery('"foo bar"'),
    ),
    true,
  )
  assert.equal(
    matchTextWithParsedQuery(
      'running foo baz bar',
      parseSearchQuery('"foo bar"'),
    ),
    false,
  )
  assert.equal(
    matchTextWithParsedQuery('删除旧会话', parseSearchQuery('删')),
    true,
  )
  assert.equal(
    matchTextWithParsedQuery('完全不相关内容', parseSearchQuery('数据库')),
    false,
  )
})

test('parseSearchQuery supports OR branches, -exclude terms/phrases, hyphenated words, and SQLite FTS5 execution', () => {
  const orCjk = parseSearchQuery('会话搜索 OR 失败')
  assert.equal(orCjk.ftsMatch, '("会话" AND "搜索") OR "失败"')
  assert.equal(orCjk.candidateFtsMatch, '("会话" AND "搜索") OR "失败"')
  assert.deepEqual(orCjk.displayTerms, ['会话', '搜索', '失败'])

  const orAscii = parseSearchQuery('PluginManager OR zsearch')
  assert.equal(orAscii.ftsMatch, '"pluginmanager" OR "zsearch"')
  assert.deepEqual(orAscii.displayTerms, ['PluginManager', 'zsearch'])

  const excludeTerm = parseSearchQuery('会话搜索 -失败')
  assert.equal(excludeTerm.ftsMatch, '("会话" AND "搜索") NOT "失败"')
  assert.equal(excludeTerm.candidateFtsMatch, '"会话" AND "搜索"')
  assert.deepEqual(excludeTerm.displayTerms, ['会话', '搜索'])

  const excludePhrase = parseSearchQuery('会话搜索 -"not a function"')
  assert.equal(
    excludePhrase.ftsMatch,
    '("会话" AND "搜索") NOT "not a function"',
  )
  assert.deepEqual(excludePhrase.displayTerms, ['会话', '搜索'])

  const multiExclude = parseSearchQuery('a OR b -c -d')
  assert.equal(multiExclude.ftsMatch, '("a" OR "b") NOT "c" NOT "d"')
  assert.equal(multiExclude.candidateFtsMatch, '"a" OR "b"')
  assert.deepEqual(multiExclude.displayTerms, ['a', 'b'])

  const excludeHanPrefix = parseSearchQuery('日志 -删')
  assert.equal(excludeHanPrefix.ftsMatch, '"日志" NOT "删"*')

  const excludeMultiToken = parseSearchQuery('日志 -会话搜索')
  assert.equal(excludeMultiToken.ftsMatch, '"日志" NOT "会话 搜索"')
  assert.equal(matchesExcludedClauses('只有搜索', excludeMultiToken), false)
  assert.equal(matchesExcludedClauses('执行会话搜索', excludeMultiToken), true)

  const excludeHyphen = parseSearchQuery('日志 -foo-bar')
  assert.equal(excludeHyphen.ftsMatch, '"日志" NOT "foo bar"')
  assert.equal(matchesExcludedClauses('foo only', excludeHyphen), false)
  assert.equal(matchesExcludedClauses('running foo-bar', excludeHyphen), true)

  // Hyphens inside words are NOT exclusions.
  const hyphenPos = parseSearchQuery('foo-bar dsh-session-manager log-only')
  assert.equal(hyphenPos.excludeClauses?.length, 0)
  assert.equal(
    hyphenPos.ftsMatch,
    '"foo" AND "bar" AND "dsh" AND "session" AND "manager" AND "log" AND "only"',
  )

  // Quoted "OR" and standalone OR act as literal word "or"; boundary ORs ignored.
  const quotedOr = parseSearchQuery('"OR"')
  assert.equal(quotedOr.ftsMatch, '"or"')
  assert.deepEqual(quotedOr.displayTerms, ['OR'])

  const loneOr = parseSearchQuery('OR')
  assert.equal(loneOr.ftsMatch, '"or"')
  assert.deepEqual(loneOr.displayTerms, ['OR'])

  const boundaryOr = parseSearchQuery('OR foo OR OR bar OR - -- -!!!')
  assert.equal(boundaryOr.ftsMatch, '"foo" OR "bar"')
  assert.deepEqual(boundaryOr.displayTerms, ['foo', 'bar'])

  // Lowercase "or" is a literal word, not an operator.
  const lowerOr = parseSearchQuery('alpha or beta')
  assert.equal(lowerOr.ftsMatch, '"alpha" AND "or" AND "beta"')

  // Exclude-only query is rejected.
  assert.throws(
    () => parseSearchQuery('-失败'),
    (error: unknown) =>
      error instanceof SessionQueryError &&
      error.code === 'SESSION_QUERY_INVALID_QUERY' &&
      /positive/i.test(error.message),
  )

  // Bucket scoping with includeExcludes true/false.
  assert.equal(
    buildBucketFtsMatchQuery(excludeTerm, ['title_tokens', 'message_tokens'], {
      includeExcludes: true,
    }),
    '({title_tokens message_tokens} : "会话" AND {title_tokens message_tokens} : "搜索") NOT {title_tokens message_tokens} : "失败"',
  )
  assert.equal(
    buildBucketFtsMatchQuery(excludeTerm, ['title_tokens', 'message_tokens'], {
      includeExcludes: false,
    }),
    '{title_tokens message_tokens} : "会话" AND {title_tokens message_tokens} : "搜索"',
  )
  assert.equal(
    buildBucketFtsMatchQuery(
      excludeTerm,
      [
        'title_tokens',
        'message_tokens',
        'tool_call_tokens',
        'tool_result_tokens',
      ],
      { includeExcludes: false },
    ),
    '"会话" AND "搜索"',
  )
  assert.equal(
    buildBucketFtsMatchQuery(orCjk, ['title_tokens']),
    '(title_tokens : "会话" AND title_tokens : "搜索") OR title_tokens : "失败"',
  )
  assert.equal(
    buildBucketFtsMatchQuery(multiExclude, ['title_tokens']),
    '(title_tokens : "a" OR title_tokens : "b") NOT title_tokens : "c" NOT title_tokens : "d"',
  )

  // Verify in-memory predicates.
  assert.equal(matchTextWithParsedQuery('执行会话搜索成功', orCjk), true)
  assert.equal(matchTextWithParsedQuery('编译 失败', orCjk), true)
  assert.equal(matchTextWithParsedQuery('无关内容', orCjk), false)
  assert.equal(matchTextWithParsedQuery('loading PluginManager', orAscii), true)
  assert.equal(matchTextWithParsedQuery('use zsearch tool', orAscii), true)
  assert.equal(matchTextWithParsedQuery('unrelated', orAscii), false)
  assert.equal(matchTextWithParsedQuery('会话搜索 成功', excludeTerm), true)
  assert.equal(matchTextWithParsedQuery('会话搜索 失败', excludeTerm), false)
  assert.equal(matchesExcludedClauses('日志里记录了失败', excludeTerm), true)
  assert.equal(matchesExcludedClauses('日志里一切正常', excludeTerm), false)

  // Verify real SQLite FTS5 executes all generated expressions cleanly.
  const db = new DatabaseSync(':memory:')
  db.exec(
    "CREATE VIRTUAL TABLE qfts USING fts5(title_tokens, message_tokens, tool_call_tokens, tool_result_tokens, content='', contentless_delete=1, tokenize = 'unicode61 remove_diacritics 2')",
  )
  const insert = db.prepare(
    'INSERT INTO qfts(rowid, title_tokens, message_tokens, tool_call_tokens, tool_result_tokens) VALUES (?, ?, ?, ?, ?)',
  )
  insert.run(
    1,
    tokenizeForIndex('会话搜索'),
    tokenizeForIndex('正常完成 PluginManager'),
    '',
    '',
  )
  insert.run(
    2,
    tokenizeForIndex('构建日志'),
    tokenizeForIndex('编译 失败 zsearch not a function'),
    '',
    '',
  )
  insert.run(
    3,
    tokenizeForIndex('会话搜索'),
    tokenizeForIndex('会话搜索 失败'),
    '',
    '',
  )
  const queryIds = (match: string): number[] =>
    (
      db
        .prepare('SELECT rowid FROM qfts WHERE qfts MATCH ? ORDER BY rowid')
        .all(match) as Array<{ rowid: number }>
    ).map((r) => Number(r.rowid))

  assert.deepEqual(queryIds(orCjk.ftsMatch), [1, 2, 3])
  assert.deepEqual(queryIds(orAscii.ftsMatch), [1, 2])
  assert.deepEqual(queryIds(excludeTerm.ftsMatch), [1])
  assert.deepEqual(queryIds(excludeTerm.candidateFtsMatch!), [1, 3])
  assert.deepEqual(
    queryIds(
      buildBucketFtsMatchQuery(
        excludeTerm,
        ['title_tokens', 'message_tokens'],
        {
          includeExcludes: true,
        },
      ),
    ),
    [1],
  )
  assert.deepEqual(
    queryIds(
      buildBucketFtsMatchQuery(
        excludeTerm,
        ['title_tokens', 'message_tokens'],
        {
          includeExcludes: false,
        },
      ),
    ),
    [1, 3],
  )
  db.close()
})
