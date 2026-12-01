import { requestJson, NetworkRequestError, CALCULATE_TIMEOUT_MS, CREATE_TIMEOUT_MS } from "./network-request.mjs";
/** P7/P8 shared-result contract. Separate from the legacy single-strategy client. */
export type SharedStrategy = "average" | "least_misery" | "fairness";
export const SHARED_STRATEGIES: SharedStrategy[] = ["average", "least_misery", "fairness"];
/** fromPlaceId = 구성원이 원래 고른 지점. savedMin은 shorter_route일 때만 정수(엔진 계산값) */
export interface BranchChange {
  fromPlaceId: string;
  reasonCode: "shorter_route" | "original_unavailable";
  savedMin: number | null;
}
export interface SharedCandidate {
  strategy: SharedStrategy;
  metrics: { walkStepsPerDay: number; costKrwPerDay: number; totalKmPerDay: number };
  summary: string;
  explanationSource: "rules" | "ai";
  days: {
    date: string;
    placeIds: string[];
    metrics: { walkSteps: number; costKrw: number; totalKm: number };
    items: {
      placeId: string;
      aiAdded: boolean;
      filled: boolean;
      source: "selected" | "rule_added" | "ai_added" | "meal_fill";
      reasonCode: string | null;
      reason: string | null;
      /** 자정부터 분. 시각을 내기 전에 계산된 결과에는 없다 */
      startMin?: number;
      endMin?: number;
      /** 지점 자동 배치로 같은 교체 그룹의 다른 지점이 들어간 경우만 (docs/branch_auto_placement.md, PR #74) */
      branch?: BranchChange;
    }[];
  }[];
  /** 실제 장소 결과에만 있는 계획 요약 (backend/candidate_results.py). 실험 설명 문장이 쓴다 */
  planning?: {
    ai_precheck?: {
      version: "somsom-place-precheck-v2";
      source: "somsom" | "rule" | "mock";
      status: "matched" | "fallback" | "mock";
      reason_code: "matched" | "mock" | "unavailable" | "timeout" | "input_limit" | "invalid_response" | "disagreement";
      checked_at: string;
      place_date_count: number;
      allowed_place_date_count: number;
      rejected_place_date_count: number;
      evidence_digest: string;
    };
    must_satisfied: boolean;
    /** 이전 세션 결과에는 없을 수 있다. */
    has_must?: boolean;
    unplaced_count: number;
    /** 예전 결과에는 없을 수 있다. "common_across_dates"일 때만 이유를 쓴다 */
    reason_aggregation?: string;
    exclusion_reason_counts: Record<string, number>;
  } | null;
}
export interface SharedResults {
  dataset: string;
  roomId: string;
  status: "collecting" | "awaiting_result" | "calculating" | "awaiting_selection" | "ready" | "draft";
  submittedCount: number;
  memberCount: number;
  /** Changes whenever a participant submits. Old candidates must be discarded. */
  revision: number;
  candidates: SharedCandidate[];
  selectedStrategy: SharedStrategy | null;
  /** Owner selection version, independent from the input revision. */
  selectionVersion: number;
  result: { strategy: SharedStrategy; days: { date: string; placeIds: string[] }[]; summary: string } | null;
}

export class SharedResultError extends Error {
  readonly status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

export function selectedCandidate(snapshot: SharedResults): SharedCandidate | null {
  if (snapshot.status !== "ready" || !snapshot.selectedStrategy) return null;
  return snapshot.candidates.find(c => c.strategy === snapshot.selectedStrategy) ?? null;
}

export function createSharedResultClient(baseUrl: string, fetcher: typeof fetch = fetch) {
  const base = baseUrl.replace(/\/$/, "");
  async function request(roomId: string, path: string, token: string, method: string,
    body?: object, signal?: AbortSignal, timeoutMs?: number): Promise<SharedResults> {
    let received;
    try {
      received = await requestJson(`${base}/rooms/${encodeURIComponent(roomId)}/${path}`, {
        method, cache: "no-store", signal,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }, { fetcher, timeoutMs });
    } catch (error) {
      if (error instanceof NetworkRequestError) throw new SharedResultError(error.message, 0);
      throw error;
    }
    const { response, value } = received;
    if (!response.ok) throw new SharedResultError(
      typeof value?.error === "string" ? value.error : "서버 결과를 불러오지 못했습니다.", response.status,
    );
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new SharedResultError("서버 응답을 읽을 수 없습니다.", response.status);
    }
    return value;
  }
  return {
    get: (roomId: string, roomToken: string, signal?: AbortSignal) =>
      request(roomId, "results", roomToken, "GET", undefined, signal),
    calculateAll: (roomId: string, ownerToken: string, revision: number, signal?: AbortSignal) =>
      request(roomId, "calculate", ownerToken, "POST", { strategies: SHARED_STRATEGIES, revision }, signal, CALCULATE_TIMEOUT_MS),
    select: (roomId: string, ownerToken: string, snapshot: Pick<SharedResults, "revision" | "selectionVersion">,
      strategy: SharedStrategy, signal?: AbortSignal) =>
      request(roomId, "selection", ownerToken, "PUT", {
        revision: snapshot.revision, selectionVersion: snapshot.selectionVersion, strategy,
      }, signal, CREATE_TIMEOUT_MS),
  };
}
