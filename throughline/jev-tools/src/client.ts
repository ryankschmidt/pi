// JEV client for Claude Code mods. Copy this file into a mod's hooks/ folder unchanged.
//
// One call sends one state and many questions to the credentialless capability broker on
// the tower and returns typed answers, the model that answered and its usage. The file has
// no engine or Node dependency: the caller passes `post`, so a mod passes $.http.fetch and a
// Node check script passes fetch, and both run this same code.
//
// Rules this file holds to (jev-experiments skill, Foundation and condition-questions):
// - No credential is sent or read. The tower authenticates the device and holds the key.
// - Questions ask whether a condition is present in a named field; code assigns the meaning.
// - A refusal or a malformed answer is returned as ok:false. It is never turned into a yes,
//   an allow or a default answer.

export const BROKER_URL = 'http://100.96.34.116:19445/v1/jev-capability'

export type Content = string | unknown[] | Record<string, unknown>
export type NoulQuestion = {
  type: 'noul'
  instructions: Content
  criteria?: { true: Content; false: Content }
}
export type ChoiceQuestion = {
  type: 'choice'
  instructions: Content
  criteria: Record<string, Content>
}
export type ScoreQuestion = {
  type: 'score'
  instructions: Content
  criteria: Content[]
}
export type BoxQuestion = { type: 'box'; instructions: Content }
export type Question = NoulQuestion | ChoiceQuestion | ScoreQuestion | BoxQuestion
export type Questions = Record<string, Question>

export type NoulAnswer = { type: 'noul'; noul: number }
export type ChoiceAnswer = {
  type: 'choice'
  choice: string
  probabilities: Record<string, number>
  confidence: number
}
export type ScoreAnswer = {
  type: 'score'
  score: number
  probabilities: Record<string, number>
  confidence: number
  legend?: Record<string, string>
}
export type BoxAnswer = { type: 'box'; box: { top: number; bottom: number; left: number; right: number }; confidence: number }
export type Answer = NoulAnswer | ChoiceAnswer | ScoreAnswer | BoxAnswer

export type Usage = { input_tokens: number; output_tokens: number }

/** The broker's long-context decision for one call: 'requested' by the caller, 'auto' when the
 * input would pass the vendor's default limits, 'default' otherwise; null from an older broker. */
export type LongContext = 'requested' | 'auto' | 'default' | null

export type JevResult =
  | {
      ok: true
      requestId: string
      model: string
      answers: Record<string, Answer>
      usage: Usage
      attempts: number | null
      durationMs: number | null
      longContext: LongContext
    }
  | { ok: false; requestId: string; reason: string; status: number | null }

export type Post = (url: string, body: string) => Promise<{ status: number; text: string }>

// Vendor question semantics from docs.typesafe.ai: a Choice takes up to 255 options and a
// Score 2 to 10 levels. These are the vendor's limits, not a local quota.
const MAX_CHOICE_OPTIONS = 255
const MIN_SCORE_LEVELS = 2
const MAX_SCORE_LEVELS = 10
const content = (x: unknown): boolean => typeof x === 'string' ? !!x.trim() : !!x && typeof x === 'object' && Object.keys(x).length > 0

/** Problems with a question map, one sentence each; an empty list means it can be sent. */
export function checkQuestions(questions: Questions): string[] {
  const problems: string[] = []
  if (!questions || typeof questions !== 'object' || Array.isArray(questions)) return ['questions must be a nonempty object']
  const ids = Object.keys(questions)
  if (ids.length === 0) problems.push('no questions were given')
  for (const id of ids) {
    const q = questions[id] as Question | undefined
    if (!q || typeof q !== 'object') {
      problems.push(`question ${id} is not an object`)
      continue
    }
    if (!content(q.instructions)) {
      problems.push(`question ${id} has no instructions; write the whole question there, the id is never sent to the model`)
    }
    if (q.type === 'noul') {
      if (q.criteria !== undefined && (!q.criteria || !content(q.criteria.true) || !content(q.criteria.false))) {
        problems.push(`question ${id} (noul) criteria needs both true and false text`)
      }
    } else if (q.type === 'choice') {
      const options = q.criteria && typeof q.criteria === 'object' ? Object.keys(q.criteria) : []
      if (options.length < 1) problems.push(`question ${id} (choice) needs at least one option`)
      if (options.length > MAX_CHOICE_OPTIONS) problems.push(`question ${id} (choice) has ${options.length} options; the vendor accepts ${MAX_CHOICE_OPTIONS}`)
    } else if (q.type === 'score') {
      const levels = Array.isArray(q.criteria) ? q.criteria.length : 0
      if (levels < MIN_SCORE_LEVELS || levels > MAX_SCORE_LEVELS) {
        problems.push(`question ${id} (score) has ${levels} levels; the vendor accepts ${MIN_SCORE_LEVELS} to ${MAX_SCORE_LEVELS}, low to high`)
      }
    } else if (q.type === 'box') {
      if ('criteria' in q) problems.push(`question ${id} (box) takes no criteria`)
    } else {
      problems.push(`question ${id} has type ${String((q as { type?: unknown }).type)}; use noul, choice, score or box`)
    }
  }
  return problems
}

function isNumber(x: unknown): x is number {
  return typeof x === 'number' && Number.isFinite(x)
}

function readAnswer(raw: unknown): Answer | null {
  if (!raw || typeof raw !== 'object') return null
  const a = raw as Record<string, unknown>
  if (a.type === 'box') {
    const b = a.box as BoxAnswer['box'] | undefined
    if (!b || ![b.top,b.bottom,b.left,b.right,a.confidence].every(x => isNumber(x) && x >= 0 && x <= 1) || b.left >= b.right || b.top >= b.bottom) return null
    return { type: 'box', box: { top:b.top, bottom:b.bottom, left:b.left, right:b.right }, confidence:a.confidence as number }
  }
  if (a.type === 'noul' && isNumber(a.noul)) return { type: 'noul', noul: a.noul }
  if (a.type === 'choice' && typeof a.choice === 'string' && isNumber(a.confidence)) {
    return { type: 'choice', choice: a.choice, confidence: a.confidence, probabilities: (a.probabilities ?? {}) as Record<string, number> }
  }
  if (a.type === 'score' && isNumber(a.score) && isNumber(a.confidence)) {
    return {
      type: 'score',
      score: a.score,
      confidence: a.confidence,
      probabilities: (a.probabilities ?? {}) as Record<string, number>,
      ...(a.legend ? { legend: a.legend as Record<string, string> } : {}),
    }
  }
  return null
}

/** Sends one state and its questions to the broker. Never throws for a broker or network failure. */
export async function evaluate(
  post: Post,
  request: { requestId: string; state: unknown; questions: Questions; assets?: Record<string, { type: 'image'; part: string }>; long_context?: boolean },
): Promise<JevResult> {
  const { requestId, state, questions } = request
  const problems = checkQuestions(questions)
  if (problems.length > 0) return { ok: false, requestId, reason: `not sent: ${problems.join('; ')}`, status: null }

  const body = JSON.stringify({
    schema: 'admin-capability-broker.request.v1',
    request_id: requestId,
    operation: 'jev.evaluate',
    state,
    questions,
    ...(request.assets ? { assets: request.assets } : {}),
    ...(request.long_context ? { long_context: true } : {}),
  })

  let response: { status: number; text: string }
  try {
    response = await post(BROKER_URL, body)
  } catch (error) {
    return { ok: false, requestId, reason: `broker unreachable: ${error instanceof Error ? error.message : String(error)}`, status: null }
  }

  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(response.text) as Record<string, unknown>
  } catch {
    return { ok: false, requestId, reason: `broker answered status ${response.status} with a body that is not JSON`, status: response.status }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, requestId, reason: 'broker returned an invalid envelope', status: response.status }
  if (parsed.status !== 'OK') {
    const state = typeof parsed.state === 'string' ? parsed.state : 'no state'
    const why = typeof parsed.reason === 'string' ? parsed.reason : 'no reason given'
    return { ok: false, requestId, reason: `broker refused (${state}): ${why}`, status: response.status }
  }

  const result = (parsed.result ?? {}) as Record<string, unknown>
  const meta = (parsed.meta ?? {}) as Record<string, unknown>
  const rawAnswers = (result.answers ?? {}) as Record<string, unknown>
  const answers: Record<string, Answer> = {}
  const missing: string[] = []
  for (const id of Object.keys(questions)) {
    const answer = readAnswer(rawAnswers[id])
    if (answer && answer.type === questions[id]!.type) answers[id] = answer
    else missing.push(id)
  }
  if (missing.length > 0) {
    return { ok: false, requestId, reason: `broker answered OK but these questions have no valid answer: ${missing.join(', ')}`, status: response.status }
  }

  const usage = (result.usage ?? {}) as Record<string, unknown>
  return {
    ok: true,
    requestId,
    model: typeof result.model === 'string' ? result.model : 'unknown',
    answers,
    usage: {
      input_tokens: isNumber(usage.input_tokens) ? usage.input_tokens : 0,
      output_tokens: isNumber(usage.output_tokens) ? usage.output_tokens : 0,
    },
    attempts: isNumber(meta.attempts) ? meta.attempts : null,
    durationMs: isNumber(meta.duration_ms) ? meta.duration_ms : null,
    longContext: meta.long_context === 'requested' || meta.long_context === 'auto' || meta.long_context === 'default' ? meta.long_context : null,
  }
}
