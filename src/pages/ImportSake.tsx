import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronLeft } from 'lucide-react';
import Papa from 'papaparse';
import {
  collection,
  doc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import { useAuth } from '../contexts/AuthContext';

// 取り込み先の項目。max は firestore.rules の文字数制限に合わせる。
const FIELDS = [
  { key: 'brewery', label: '酒蔵', required: true, max: 100 },
  { key: 'brand', label: '銘柄', required: true, max: 100 },
  { key: 'bottle', label: 'ボトル・詳細', required: true, max: 100 },
  { key: 'description', label: '説明・特徴', required: false, max: 1000 },
  { key: 'imageUrl', label: '画像URL', required: false, max: 2048 },
] as const;

type FieldKey = (typeof FIELDS)[number]['key'];
type Mapping = Record<FieldKey, number>; // CSV の列番号。-1 は「指定しない」
type SakeRow = Record<FieldKey, string> & { line: number };
type SkippedRow = { line: number; name: string; reason: string };

// UTF-8 として読めなければ Shift_JIS（Excel で保存した CSV に多い）として読む
function decodeCsv(buffer: ArrayBuffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder('shift_jis').decode(buffer);
  }
}

function validate(row: SakeRow): string | null {
  for (const field of FIELDS) {
    if (field.required && !row[field.key]) return `${field.label}が空です`;
    if (row[field.key].length > field.max) return `${field.label}が${field.max}文字を超えています`;
  }
  // firestore.rules の isValidSakeImageUrl と同じ条件
  if (row.imageUrl && !/^https:\/\/.+$/.test(row.imageUrl)) {
    return '画像URLは https:// で始まるURLにしてください';
  }
  return null;
}

const rowName = (row: SakeRow) => [row.brewery, row.brand, row.bottle].filter(Boolean).join(' / ');

async function existsInDb(row: SakeRow) {
  const snapshot = await getDocs(
    query(
      collection(db, 'sakes'),
      where('brewery', '==', row.brewery),
      where('brand', '==', row.brand),
      where('bottle', '==', row.bottle),
      limit(1),
    ),
  );
  return !snapshot.empty;
}

export default function ImportSake() {
  const navigate = useNavigate();
  const { user, profile } = useAuth();

  const [csv, setCsv] = useState<string[][]>([]); // 1行目は見出し
  const [mapping, setMapping] = useState<Mapping | null>(null);
  const [newRows, setNewRows] = useState<SakeRow[] | null>(null);
  const [skipped, setSkipped] = useState<SkippedRow[]>([]);
  const [result, setResult] = useState<{ added: number; failed: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const resetCheck = () => {
    setNewRows(null);
    setSkipped([]);
    setResult(null);
    setError('');
  };

  const handleFile = async (file: File | undefined) => {
    resetCheck();
    setMapping(null);
    if (!file) return;

    const { data } = Papa.parse<string[]>(decodeCsv(await file.arrayBuffer()), {
      skipEmptyLines: true,
    });
    if (data.length < 2) {
      setError('データ行がありません。1行目を見出し、2行目以降をデータにしてください。');
      return;
    }
    setCsv(data);
    setMapping(Object.fromEntries(FIELDS.map((f) => [f.key, -1])) as Mapping);
  };

  // 入力エラー → CSV 内の重複 → 登録済みとの重複 の順に確認し、新規の行だけを残す
  const handleCheck = async () => {
    if (!mapping) return;
    resetCheck();
    setLoading(true);
    try {
      const skippedRows: SkippedRow[] = [];
      const candidates: SakeRow[] = [];
      const seen = new Set<string>();

      csv.slice(1).forEach((cells, i) => {
        const row = { line: i + 2 } as SakeRow;
        for (const field of FIELDS) {
          const column = mapping[field.key];
          row[field.key] = column >= 0 ? (cells[column] ?? '').trim() : '';
        }
        const key = JSON.stringify([row.brewery, row.brand, row.bottle]);
        const reason = validate(row);

        if (reason) {
          skippedRows.push({ line: row.line, name: rowName(row), reason });
        } else if (seen.has(key)) {
          skippedRows.push({ line: row.line, name: rowName(row), reason: 'CSV内で重複しています' });
        } else {
          seen.add(key);
          candidates.push(row);
        }
      });

      const rows: SakeRow[] = [];
      for (const row of candidates) {
        if (await existsInDb(row)) {
          const reason = '登録済みの日本酒と重複しています';
          skippedRows.push({ line: row.line, name: rowName(row), reason });
        } else {
          rows.push(row);
        }
      }

      setNewRows(rows);
      setSkipped(skippedRows.sort((a, b) => a.line - b.line));
    } catch (e) {
      console.error('Error checking sakes:', e);
      setError('確認に失敗しました。時間をおいてもう一度お試しください。');
    } finally {
      setLoading(false);
    }
  };

  // 一括書き込みは1回500件まで。失敗した回の行は件数だけ数えて次へ進む。
  const handleImport = async () => {
    if (!user || !newRows) return;
    setLoading(true);
    let added = 0;
    let failed = 0;
    for (let i = 0; i < newRows.length; i += 500) {
      const chunk = newRows.slice(i, i + 500);
      const batch = writeBatch(db);
      for (const row of chunk) {
        batch.set(doc(collection(db, 'sakes')), {
          brewery: row.brewery,
          brand: row.brand,
          bottle: row.bottle,
          description: row.description,
          ...(row.imageUrl ? { imageUrl: row.imageUrl } : {}),
          createdAt: serverTimestamp(),
          createdBy: user.uid,
        });
      }
      try {
        await batch.commit();
        added += chunk.length;
      } catch (e) {
        console.error('Error importing sakes:', e);
        failed += chunk.length;
      }
    }
    setResult({ added, failed });
    setLoading(false);
  };

  const missingRequired = !!mapping && FIELDS.some((f) => f.required && mapping[f.key] < 0);

  return (
    <div className="max-w-xl mx-auto pt-6 px-4 pb-20">
      <div className="flex items-center mb-6">
        <button
          onClick={() => navigate(-1)}
          className="p-2 -ml-2 text-slate-500 hover:text-slate-900"
        >
          <ChevronLeft className="w-5 h-5" />
        </button>
        <div className="flex-1 text-center font-bold text-slate-900">CSVから日本酒を一括登録</div>
        <div className="w-9" />
      </div>

      {profile?.role !== 'admin' ? (
        <p className="text-sm text-slate-500 text-center">この機能は管理者のみ利用できます。</p>
      ) : (
        <div className="space-y-6">
          {error && (
            <p className="text-sm text-amber-700 bg-amber-50 rounded-xl px-4 py-3">{error}</p>
          )}

          <div>
            <label className="block text-sm font-medium text-slate-700 mb-2">CSVファイル</label>
            <input
              type="file"
              accept=".csv,text/csv"
              onChange={(e) => handleFile(e.target.files?.[0])}
              className="w-full text-sm text-slate-700 file:mr-3 file:px-4 file:py-2 file:rounded-xl file:border file:border-indigo-600 file:bg-white file:text-indigo-600 file:font-medium file:cursor-pointer hover:file:bg-indigo-50"
            />
            <p className="text-xs text-slate-500 mt-2">
              1行目は見出しにしてください。文字コード（UTF-8 / Shift_JIS）は自動で判別します。
            </p>
          </div>

          {mapping && (
            <div className="space-y-4">
              <div>
                <p className="text-sm font-medium text-slate-700">CSVの列との対応</p>
                <p className="text-xs text-slate-500 mt-1">
                  各項目に対応するCSVの列を選択してください。* の項目は必須です。
                </p>
              </div>
              {FIELDS.map((field) => (
                <div key={field.key}>
                  <label className="block text-sm text-slate-700 mb-1">
                    {field.label}
                    {field.required ? <span className="text-rose-600"> *</span> : '（任意）'}
                  </label>
                  <select
                    value={mapping[field.key]}
                    onChange={(e) => {
                      setMapping({ ...mapping, [field.key]: Number(e.target.value) });
                      resetCheck();
                    }}
                    className="w-full bg-white border border-slate-200 rounded-xl px-4 py-3 focus:ring-2 focus:ring-indigo-500 outline-none"
                  >
                    <option value={-1}></option>
                    {csv[0].map((header, i) => (
                      <option key={i} value={i}>
                        {header || `列${i + 1}`}
                      </option>
                    ))}
                  </select>
                </div>
              ))}

              <button
                onClick={handleCheck}
                disabled={loading || missingRequired}
                className="w-full bg-white border border-indigo-600 text-indigo-600 py-3 rounded-xl font-medium disabled:opacity-50 hover:bg-indigo-50 transition-colors"
              >
                {loading && !newRows ? '確認中...' : '内容を確認する'}
              </button>
            </div>
          )}

          {newRows && (
            <div className="space-y-4">
              <p className="text-sm text-slate-700">
                新規 <span className="font-bold">{newRows.length}</span> 件 / スキップ{' '}
                <span className="font-bold">{skipped.length}</span> 件
              </p>

              {result ? (
                <p className="text-sm text-emerald-700 bg-emerald-50 rounded-xl px-4 py-3">
                  {result.added} 件を登録しました。
                  {result.failed > 0 && ` ${result.failed} 件は登録に失敗しました。`}
                </p>
              ) : (
                <button
                  onClick={handleImport}
                  disabled={loading || newRows.length === 0}
                  className="w-full bg-indigo-600 text-white py-4 rounded-xl font-medium disabled:opacity-50 shadow-md hover:bg-indigo-700 transition-colors"
                >
                  {loading ? '登録中...' : `${newRows.length} 件を登録する`}
                </button>
              )}

              {skipped.length > 0 && (
                <div>
                  <p className="text-sm font-medium text-slate-700 mb-2">スキップする行</p>
                  <ul className="text-sm divide-y divide-slate-100 bg-white border border-slate-200 rounded-xl">
                    {skipped.map((row) => (
                      <li key={row.line} className="px-4 py-2">
                        <span className="text-slate-500">{row.line}行目</span>{' '}
                        <span className="text-slate-900">{row.name || '（空）'}</span>
                        <p className="text-amber-700 text-xs">{row.reason}</p>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
