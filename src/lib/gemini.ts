/**
 * Gemini クライアント Facade
 *
 * セキュリティ強化設計:
 * 1. API キーの暗号化・IndexedDB保管は geminiCrypto.ts が担当
 * 2. 実際の復号処理および Gemini API 通信はすべて Web Worker (gemini.worker.ts) 内に隔離
 * 3. メインスレッド（UI スレッド）には平文の API キーが一切流れないため、
 *    メインスレッド上のサードパーティ製ライブラリの改ざんや XSS からキーを完全隔離・保護
 */

import { hasUserApiKey, storeEncryptedApiKey, clearEncryptedApiKey } from './geminiCrypto';
import { RecommendQuest } from '../types';
import type { GeminiWorkerRequest, GeminiWorkerResponse } from '../workers/gemini.worker';

export { hasUserApiKey };

/**
 * ユーザーが入力した API キーを安全に暗号化して保存
 */
export async function setUserApiKey(key: string): Promise<void> {
  const trimmed = key.trim();
  if (!trimmed) {
    await clearEncryptedApiKey();
  } else {
    await storeEncryptedApiKey(trimmed);
  }
}

// -------------------------------------------------------------
// Web Worker 管理 (Lazy Singleton)
// -------------------------------------------------------------
let workerInstance: Worker | null = null;
const pendingRequests = new Map<
  string,
  {
    resolve: (val: any) => void;
    reject: (err: any) => void;
  }
>();

function getWorker(): Worker {
  if (!workerInstance) {
    workerInstance = new Worker(
      new URL('../workers/gemini.worker.ts', import.meta.url),
      { type: 'module' }
    );

    workerInstance.onmessage = (event: MessageEvent<GeminiWorkerResponse>) => {
      const { id, success, data, error } = event.data;
      const pending = pendingRequests.get(id);
      if (!pending) return;

      pendingRequests.delete(id);

      if (success) {
        pending.resolve(data);
      } else {
        pending.reject(new Error(error || 'AI処理の実行中にエラーが発生しました。'));
      }
    };

    workerInstance.onerror = (err) => {
      console.error('[Gemini Worker Error]', err);
      // 未解決のリクエストがあればすべてエラーにする
      pendingRequests.forEach((pending) => {
        pending.reject(new Error('AI Worker プロセスで予期せぬエラーが発生しました。'));
      });
      pendingRequests.clear();
      // クラッシュした場合は再生成できるようにリセット
      workerInstance = null;
    };
  }

  return workerInstance;
}

/**
 * Worker に安全に処理を委譲するヘルパー
 */
function sendWorkerRequest<T>(
  action: GeminiWorkerRequest['action'],
  payload: any
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const worker = getWorker();
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

    pendingRequests.set(id, { resolve, reject });

    const requestMsg: GeminiWorkerRequest = {
      id,
      action,
      payload,
    };

    worker.postMessage(requestMsg);
  });
}

// -------------------------------------------------------------
// AI 各種機能のエクスポート（シグネチャ互換性を完全維持）
// -------------------------------------------------------------

export async function generateTasteComment(params: {
  type: '香りの印象' | '味わいの印象';
  selectedWords: string[];
  pastComments: string[];
}): Promise<string> {
  return sendWorkerRequest<string>('generateTasteComment', params);
}

export async function generateQueryEmbedding(
  text: string,
  dimension: number
): Promise<number[]> {
  return sendWorkerRequest<number[]>('generateQueryEmbedding', { text, dimension });
}

export async function generateFlavorImagePrompt(
  name: string,
  embedding: number[]
): Promise<string> {
  return sendWorkerRequest<string>('generateFlavorImagePrompt', { name, embedding });
}

export async function generateFlavorImage(
  prompt: string
): Promise<{ base64Data: string; mimeType: string }> {
  return sendWorkerRequest<{ base64Data: string; mimeType: string }>(
    'generateFlavorImage',
    { prompt }
  );
}

export async function generateVectorAnalysisComment(params: {
  name: string;
  text?: string;
  vector: number[];
  statsSummary: {
    topPositiveDimensions: { dimIndex: number; value: number; mean: number; ratio: number }[];
    topNegativeDimensions: { dimIndex: number; value: number; mean: number; ratio: number }[];
    averageSimilarityToMean: number;
  };
}): Promise<string> {
  return sendWorkerRequest<string>('generateVectorAnalysisComment', params);
}

export async function generateUserTasteAnalysis(params: {
  userName: string;
  reviewCount: number;
  userPreferenceVector: number[];
  sampleReviews: string[];
}): Promise<string> {
  return sendWorkerRequest<string>('generateUserTasteAnalysis', params);
}

export async function generateRecommendQuest(
  embedding: number[],
  condition: RecommendQuest
): Promise<RecommendQuest> {
  return sendWorkerRequest<RecommendQuest>('generateRecommendQuest', {
    embedding,
    condition,
  });
}
