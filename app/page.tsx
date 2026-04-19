"use client";

import * as duckdb from "@duckdb/duckdb-wasm";
import type { AsyncDuckDB, AsyncDuckDBConnection } from "@duckdb/duckdb-wasm";
import clsx from "clsx";
import { useEffect, useMemo, useState, useTransition } from "react";
import { signIn, signOut, useSession } from "next-auth/react";
import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";

type PlannerUser = {
  emailHash: string;
  name: string | null;
  image: string | null;
};

export type Subject = {
  id: string;
  name: string;
  courseYear: number;
  semester: string;
  cfu: number;
  createdAt: string;
};

type GroupedSubjects = {
  index: number;
  subjects: Subject[];
};

type AlternativeSchedule = {
  id: string;
  rationale: string;
  createdAt: string;
  authorEmail: string;
  authorName: string | null;
  score: number;
  upvotes: number;
  downvotes: number;
  currentUserVote: number;
  groups: GroupedSubjects[];
};

type Snapshot = {
  subjects: Subject[];
  basePlanSubjects: Subject[];
  unassignedSubjects: Subject[];
  basePlanGroups: GroupedSubjects[];
  alternatives: AlternativeSchedule[];
  podium: AlternativeSchedule[];
};

type QueryRow = Record<string, unknown> & {
  toJSON?: () => Record<string, unknown>;
};

const DATASETS = [
  {
    tableName: "subjects",
    fileName: "subjects.parquet",
    createSql: `CREATE TABLE IF NOT EXISTS subjects (
      id VARCHAR,
      name VARCHAR,
      course_year INTEGER,
      semester VARCHAR,
      cfu INTEGER,
      created_at TIMESTAMP
    )`,
  },
  {
    tableName: "base_schedule_items",
    fileName: "base_schedule_items.parquet",
    createSql: `CREATE TABLE IF NOT EXISTS base_schedule_items (
      subject_id VARCHAR,
      sort_order INTEGER,
      created_at TIMESTAMP
    )`,
  },
  {
    tableName: "alternative_schedules",
    fileName: "alternative_schedules.parquet",
    createSql: `CREATE TABLE IF NOT EXISTS alternative_schedules (
      id VARCHAR,
      author_email VARCHAR,
      author_name VARCHAR,
      rationale VARCHAR,
      created_at TIMESTAMP
    )`,
  },
  {
    tableName: "alternative_schedule_items",
    fileName: "alternative_schedule_items.parquet",
    createSql: `CREATE TABLE IF NOT EXISTS alternative_schedule_items (
      id VARCHAR,
      alternative_id VARCHAR,
      subject_id VARCHAR,
      sort_order INTEGER
    )`,
  },
  {
    tableName: "votes",
    fileName: "votes.parquet",
    createSql: `CREATE TABLE IF NOT EXISTS votes (
      schedule_id VARCHAR,
      user_email VARCHAR,
      vote INTEGER,
      created_at TIMESTAMP
    )`,
  },
] as const;

let dbPromise: Promise<AsyncDuckDB> | null = null;
let dbMutex: Promise<void> = Promise.resolve();
let isDbInitialized = false;

function sqlString(value: string | null | undefined) {
  if (value == null) {
    return "NULL";
  }
  return `'${value.replaceAll("'", "''")}'`;
}

function sqlTimestamp(value: string) {
  return `TIMESTAMP ${sqlString(value)}`;
}

function tableToRows<T>(table: { toArray: () => QueryRow[] }) {
  return table.toArray().map((row) => {
    const json = typeof row.toJSON === "function" ? row.toJSON() : row;
    return json as T;
  });
}

function mapSubject(row: {
  id: string;
  name: string;
  course_year: number;
  semester?: string;
  cfu: number;
  created_at: string;
}): Subject {
  return {
    id: row.id,
    name: row.name,
    courseYear: Number(row.course_year),
    semester: row.semester ? String(row.semester) : "1",
    cfu: Number(row.cfu),
    createdAt: row.created_at,
  };
}

function groupSubjects(subjects: Subject[]) {
  const groups: GroupedSubjects[] = [];
  let currentGroup: Subject[] = [];
  let currentYear: number | null = null;

  for (const subject of subjects) {
    if (
      currentGroup.length === 3 ||
      (currentYear !== null && subject.courseYear !== currentYear)
    ) {
      groups.push({
        index: groups.length + 1,
        subjects: currentGroup,
      });
      currentGroup = [];
    }
    currentGroup.push(subject);
    currentYear = subject.courseYear;
  }

  if (currentGroup.length > 0) {
    groups.push({
      index: groups.length + 1,
      subjects: currentGroup,
    });
  }

  return groups;
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("it-IT", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

function buildOrderDraft(subjects: Subject[]) {
  return Object.fromEntries(
    subjects.map((subject, index) => [subject.id, index + 1]),
  );
}

function exportScheduleToPDF(
  title: string,
  author: string,
  groups: GroupedSubjects[],
  selectedYears?: number[],
) {
  const doc = new jsPDF();

  doc.setFontSize(22);
  doc.setTextColor(15, 23, 42);
  doc.text(title, 14, 22);

  doc.setFontSize(11);
  doc.setTextColor(100);
  doc.text(`Autore: ${author}`, 14, 30);
  doc.text(`Generato il: ${new Date().toLocaleDateString("it-IT")}`, 14, 36);
  if (selectedYears && selectedYears.length > 0) {
    doc.text(`Filtro Anni: ${selectedYears.sort().join(", ")}`, 14, 42);
  }

  let startY = selectedYears && selectedYears.length > 0 ? 52 : 46;
  let totalCfu = 0;
  let totalExams = 0;

  const filteredGroups = groups
    .map((group) => {
      if (!selectedYears || selectedYears.length === 0) return group;
      return {
        ...group,
        subjects: group.subjects.filter((s) =>
          selectedYears.includes(s.courseYear),
        ),
      };
    })
    .filter((group) => group.subjects.length > 0);

  filteredGroups.forEach((group) => {
    if (startY > 250) {
      doc.addPage();
      startY = 20;
    }

    const body = group.subjects.map((s) => {
      totalCfu += s.cfu;
      totalExams += 1;
      return [s.name, String(s.courseYear), s.semester, String(s.cfu)];
    });

    autoTable(doc, {
      startY: startY,
      head: [[`Gruppo ${group.index}`, "Anno", "Semestre", "CFU"]],
      body: body,
      theme: "grid",
      headStyles: { fillColor: [14, 165, 233] },
      styles: { fontSize: 10, cellPadding: 4 },
      columnStyles: {
        0: { cellWidth: 90 },
        1: { cellWidth: 25, halign: "center" },
        2: { cellWidth: 30, halign: "center" },
        3: { cellWidth: 20, halign: "center" },
      },
      margin: { top: 10 },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    startY = (doc as any).lastAutoTable.finalY + 10;
  });

  if (startY > 260) {
    doc.addPage();
    startY = 20;
  }

  doc.setFontSize(12);
  doc.setTextColor(15, 23, 42);
  doc.text(
    `Totale Esami: ${totalExams}  •  Totale CFU: ${totalCfu}`,
    14,
    startY + 5,
  );

  doc.save(`${title.replace(/[^a-z0-9]/gi, "_").toLowerCase()}.pdf`);
}

async function getDatabase() {
  if (!dbPromise) {
    dbPromise = (async () => {
      const bundle = await duckdb.selectBundle(duckdb.getJsDelivrBundles());
      const workerUrl = URL.createObjectURL(
        new Blob([`importScripts("${bundle.mainWorker!}");`], {
          type: "text/javascript",
        }),
      );
      const worker = new Worker(workerUrl);
      const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker);
      await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
      URL.revokeObjectURL(workerUrl);
      return db;
    })();
  }
  return dbPromise;
}

async function fetchDataset(fileName: string) {
  // Il timestamp forza il browser e Next.js a ignorare la cache di rete e scaricare la versione fresca da S3
  const response = await fetch(`/api/storage/${fileName}?t=${Date.now()}`, {
    cache: "no-store",
  });
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Impossibile caricare ${fileName}.`);
  }
  const data = await response.json();
  if (!data.base64) return null;

  // Decodifica nativa ultra-veloce da Base64 a Uint8Array tramite Data URI
  const dataUri = `data:application/octet-stream;base64,${data.base64}`;
  const fetchResponse = await fetch(dataUri);
  const arrayBuffer = await fetchResponse.arrayBuffer();

  return new Uint8Array(arrayBuffer);
}

async function uploadDataset(fileName: string, buffer: Uint8Array) {
  // Codifica nativa da Uint8Array a Base64 tramite FileReader
  const base64Data = await new Promise<string>((resolve, reject) => {
    // ArrayBuffer di copia per evitare problemi di SharedArrayBuffer col type checker di TS
    const safeBuffer = new Uint8Array(buffer.byteLength);
    safeBuffer.set(buffer);

    const blob = new Blob([safeBuffer], { type: "application/octet-stream" });
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      // Estrae solo la parte Base64 dopo la virgola (data:application/octet-stream;base64,...)
      resolve(result.split(",")[1]);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });

  const response = await fetch(`/api/storage/${fileName}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ base64: base64Data }),
  });
  if (response.status === 401) {
    throw new Error("Serve il login con Google per salvare le modifiche.");
  }
  if (!response.ok) {
    throw new Error(`Impossibile salvare ${fileName}.`);
  }
}

async function withPlannerDb<T>(
  task: (ctx: { db: AsyncDuckDB; conn: AsyncDuckDBConnection }) => Promise<T>,
): Promise<T> {
  // Aspettiamo che il task precedente finisca prima di iniziare il nuovo
  let releaseLock: () => void;
  const lockPromise = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });

  const previousMutex = dbMutex;
  dbMutex = previousMutex.then(() => lockPromise);
  await previousMutex;

  try {
    const db = await getDatabase();
    // Invece di resettare tutto, ci assicuriamo di ricaricare/sostituire le tabelle in sicurezza.
    const conn = await db.connect();

    try {
      if (!isDbInitialized) {
        for (const dataset of DATASETS) {
          // Prima creiamo sempre la tabella con lo schema rigido corretto
          await conn.query(`DROP TABLE IF EXISTS ${dataset.tableName}`);
          await conn.query(
            dataset.createSql.replace(
              "CREATE TABLE IF NOT EXISTS",
              "CREATE TABLE",
            ),
          );

          const buffer = await fetchDataset(dataset.fileName);
          if (buffer) {
            await db.registerFileBuffer(dataset.fileName, buffer);

            // Inseriamo i dati dal Parquet facendo affidamento sul cast automatico di DuckDB
            let selectQuery = `SELECT * FROM read_parquet('${dataset.fileName}', union_by_name=true)`;
            if (dataset.tableName === "subjects") {
              selectQuery = `SELECT id, name, CAST(course_year AS INTEGER) AS course_year, CAST(semester AS VARCHAR) AS semester, cfu, created_at FROM read_parquet('${dataset.fileName}', union_by_name=true)`;
            }

            try {
              await conn.query(
                `INSERT INTO ${dataset.tableName} ${selectQuery}`,
              );
            } catch (e) {
              console.error(
                `Errore nell'inserimento dei dati da ${dataset.fileName}:`,
                e,
              );
              // Se la lettura Parquet fallisce, svuotiamo la tabella corrotta e
              // la reinizializziamo in modo che il prossimo inserimento generi un file valido
              await conn.query(`DELETE FROM ${dataset.tableName}`);
            }
          }
        }
        isDbInitialized = true;
      }

      return await task({ db, conn });
    } finally {
      await conn.close();
    }
  } finally {
    releaseLock!();
  }
}

async function persistAll(db: AsyncDuckDB, conn: AsyncDuckDBConnection) {
  for (const dataset of DATASETS) {
    // Generiamo un nome univoco per l'export per forzare DuckDB a creare un nuovo file
    // nel suo file system virtuale senza riutilizzare vecchi buffer
    const exportName = `export_${Date.now()}_${dataset.fileName}`;
    await conn.query(
      `COPY ${dataset.tableName} TO '${exportName}' (FORMAT parquet)`,
    );
    const buffer = await db.copyFileToBuffer(exportName);
    await uploadDataset(dataset.fileName, buffer);
    // Puliamo la RAM di DuckDB
    await db.dropFile(exportName);
  }
}

async function loadSnapshot(
  currentUserEmailHash: string | null,
): Promise<Snapshot> {
  return withPlannerDb(async ({ conn }) => {
    const subjects = tableToRows<{
      id: string;
      name: string;
      course_year: number;
      cfu: number;
      created_at: string;
    }>(
      await conn.query(
        `SELECT * FROM subjects ORDER BY course_year ASC, created_at ASC, name ASC`,
      ),
    ).map(mapSubject);

    const basePlanSubjects = tableToRows<{
      id: string;
      name: string;
      course_year: number;
      cfu: number;
      created_at: string;
    }>(
      await conn.query(`
        SELECT
          b.subject_id AS id,
          s.name,
          s.course_year,
          s.semester,
          s.cfu,
          s.created_at
        FROM base_schedule_items b
        JOIN subjects s ON s.id = b.subject_id
        ORDER BY b.sort_order, s.created_at
      `),
    ).map(mapSubject);

    const subjectIdsInBase = new Set(
      basePlanSubjects.map((subject) => subject.id),
    );
    const unassignedSubjects = subjects.filter(
      (subject) => !subjectIdsInBase.has(subject.id),
    );

    const alternativeRows = tableToRows<{
      id: string;
      author_email: string;
      author_name: string | null;
      rationale: string;
      created_at: string;
      score: number;
      upvotes: number;
      downvotes: number;
      current_user_vote: number;
    }>(
      await conn.query(`
        SELECT
          s.id,
          s.author_email,
          s.author_name,
          s.rationale,
          s.created_at,
          COALESCE(SUM(v.vote), 0) AS score,
          COALESCE(SUM(CASE WHEN v.vote = 1 THEN 1 ELSE 0 END), 0) AS upvotes,
          COALESCE(SUM(CASE WHEN v.vote = -1 THEN 1 ELSE 0 END), 0) AS downvotes,
          COALESCE(MAX(CASE WHEN v.user_email = ${sqlString(currentUserEmailHash ?? "")} THEN v.vote ELSE 0 END), 0) AS current_user_vote
        FROM alternative_schedules s
        LEFT JOIN votes v ON v.schedule_id = s.id
        GROUP BY s.id, s.author_email, s.author_name, s.rationale, s.created_at
        ORDER BY score DESC, s.created_at ASC
      `),
    );

    const alternativeItems = tableToRows<{
      alternative_id: string;
      id: string;
      name: string;
      course_year: number;
      cfu: number;
      created_at: string;
    }>(
      await conn.query(`
        SELECT
          i.alternative_id,
          i.subject_id AS id,
          s.name,
          s.course_year,
          s.semester,
          s.cfu,
          s.created_at
        FROM alternative_schedule_items i
        JOIN subjects s ON s.id = i.subject_id
        ORDER BY i.alternative_id, i.sort_order
      `),
    );

    const itemsByAlternative = new Map<string, Subject[]>();
    for (const item of alternativeItems) {
      const list = itemsByAlternative.get(item.alternative_id) ?? [];
      list.push(mapSubject(item));
      itemsByAlternative.set(item.alternative_id, list);
    }

    const alternatives = alternativeRows.map((row) => {
      const orderedSubjects = itemsByAlternative.get(row.id) ?? [];
      return {
        id: row.id,
        rationale: row.rationale,
        createdAt: row.created_at,
        authorEmail: row.author_email,
        authorName: row.author_name,
        score: Number(row.score),
        upvotes: Number(row.upvotes),
        downvotes: Number(row.downvotes),
        currentUserVote: Number(row.current_user_vote),
        groups: groupSubjects(orderedSubjects),
      };
    });

    return {
      subjects,
      basePlanSubjects,
      unassignedSubjects,
      basePlanGroups: groupSubjects(basePlanSubjects),
      alternatives,
      podium: alternatives.slice(0, 3),
    };
  });
}

async function addSubjectRecord(
  name: string,
  courseYear: number,
  semester: string,
  cfu: number,
) {
  const timestamp = new Date().toISOString();
  await withPlannerDb(async ({ db, conn }) => {
    await conn.query(`
      INSERT INTO subjects VALUES (
        ${sqlString(crypto.randomUUID())},
        ${sqlString(name.trim())},
        ${courseYear},
        ${sqlString(semester.trim())},
        ${cfu},
        ${sqlTimestamp(timestamp)}
      )
    `);
    await persistAll(db, conn);
  });
}

async function editSubjectRecord(
  id: string,
  name: string,
  courseYear: number,
  semester: string,
  cfu: number,
) {
  await withPlannerDb(async ({ db, conn }) => {
    await conn.query(`
      UPDATE subjects
      SET name = ${sqlString(name.trim())},
          course_year = ${courseYear},
          semester = ${sqlString(semester.trim())},
          cfu = ${cfu}
      WHERE id = ${sqlString(id)}
    `);
    await persistAll(db, conn);
  });
}

async function appendToBasePlan(subjectId: string) {
  const timestamp = new Date().toISOString();
  await withPlannerDb(async ({ db, conn }) => {
    const rows = tableToRows<{ max_order: number }>(
      await conn.query(`
        SELECT COALESCE(MAX(sort_order), 0) AS max_order
        FROM base_schedule_items
      `),
    );

    await conn.query(`
      INSERT INTO base_schedule_items VALUES (
        ${sqlString(subjectId)},
        ${Number(rows[0]?.max_order ?? 0) + 1},
        ${sqlTimestamp(timestamp)}
      )
    `);
    await persistAll(db, conn);
  });
}

async function removeFromBasePlan(subjectId: string) {
  await withPlannerDb(async ({ db, conn }) => {
    await conn.query(`
      DELETE FROM base_schedule_items
      WHERE subject_id = ${sqlString(subjectId)}
    `);
    await persistAll(db, conn);
  });
}

async function moveBasePlanSubject(
  subjectId: string,
  direction: "up" | "down",
) {
  await withPlannerDb(async ({ db, conn }) => {
    const orderedRows = tableToRows<{ subject_id: string; sort_order: number }>(
      await conn.query(`
        SELECT subject_id, sort_order
        FROM base_schedule_items
        ORDER BY sort_order
      `),
    );

    const currentIndex = orderedRows.findIndex(
      (row) => row.subject_id === subjectId,
    );
    const targetIndex =
      direction === "up" ? currentIndex - 1 : currentIndex + 1;
    if (
      currentIndex < 0 ||
      targetIndex < 0 ||
      targetIndex >= orderedRows.length
    ) {
      return;
    }

    const current = orderedRows[currentIndex];
    const target = orderedRows[targetIndex];

    await conn.query(`
      UPDATE base_schedule_items
      SET sort_order = CASE
        WHEN subject_id = ${sqlString(current.subject_id)} THEN ${target.sort_order}
        WHEN subject_id = ${sqlString(target.subject_id)} THEN ${current.sort_order}
        ELSE sort_order
      END
      WHERE subject_id IN (${sqlString(current.subject_id)}, ${sqlString(target.subject_id)})
    `);
    await persistAll(db, conn);
  });
}

async function submitAlternative(
  user: PlannerUser,
  rationale: string,
  orderedSubjectIds: string[],
) {
  const scheduleId = crypto.randomUUID();
  const timestamp = new Date().toISOString();

  await withPlannerDb(async ({ db, conn }) => {
    await conn.query(`
      INSERT INTO alternative_schedules VALUES (
        ${sqlString(scheduleId)},
        ${sqlString(user.emailHash)},
        ${sqlString(user.name)},
        ${sqlString(rationale.trim())},
        ${sqlTimestamp(timestamp)}
      )
    `);

    for (const [index, subjectId] of orderedSubjectIds.entries()) {
      await conn.query(`
        INSERT INTO alternative_schedule_items VALUES (
          ${sqlString(crypto.randomUUID())},
          ${sqlString(scheduleId)},
          ${sqlString(subjectId)},
          ${index + 1}
        )
      `);
    }

    await persistAll(db, conn);
  });
}

async function voteAlternative(
  scheduleId: string,
  userEmail: string,
  vote: 1 | -1,
) {
  const timestamp = new Date().toISOString();

  await withPlannerDb(async ({ db, conn }) => {
    const existingVoteRows = tableToRows<{ vote: number }>(
      await conn.query(`
        SELECT vote
        FROM votes
        WHERE schedule_id = ${sqlString(scheduleId)}
          AND user_email = ${sqlString(userEmail)}
        LIMIT 1
      `),
    );

    await conn.query(`
      DELETE FROM votes
      WHERE schedule_id = ${sqlString(scheduleId)}
        AND user_email = ${sqlString(userEmail)}
    `);

    if (Number(existingVoteRows[0]?.vote ?? 0) !== vote) {
      await conn.query(`
        INSERT INTO votes VALUES (
          ${sqlString(scheduleId)},
          ${sqlString(userEmail)},
          ${vote},
          ${sqlTimestamp(timestamp)}
        )
      `);
    }

    await persistAll(db, conn);
  });
}

async function hashString(message: string) {
  const msgBuffer = new TextEncoder().encode(message.toLowerCase().trim());
  const hashBuffer = await crypto.subtle.digest("SHA-256", msgBuffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

function ExportButton({
  title,
  author,
  groups,
  availableYears,
}: {
  title: string;
  author: string;
  groups: GroupedSubjects[];
  availableYears: number[];
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [selectedYears, setSelectedYears] = useState<number[]>([]);

  const handleToggleYear = (year: number) => {
    setSelectedYears((prev) =>
      prev.includes(year) ? prev.filter((y) => y !== year) : [...prev, year],
    );
  };

  const handleExport = () => {
    exportScheduleToPDF(title, author, groups, selectedYears);
    setIsOpen(false);
  };

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className="rounded-full bg-indigo-500/20 px-4 py-2 text-sm font-medium text-indigo-200 transition hover:bg-indigo-500/30"
      >
        Stampa PDF
      </button>

      {isOpen && (
        <div className="absolute right-0 top-full mt-2 z-10 w-64 rounded-2xl border border-white/10 bg-slate-900 p-4 shadow-xl backdrop-blur">
          <p className="text-sm font-medium text-white mb-3">Filtra per Anno</p>
          <div className="space-y-2 mb-4">
            {availableYears.map((year) => (
              <label
                key={year}
                className="flex items-center gap-2 text-sm text-slate-300 cursor-pointer hover:text-white transition"
              >
                <input
                  type="checkbox"
                  checked={selectedYears.includes(year)}
                  onChange={() => handleToggleYear(year)}
                  className="rounded border-white/10 bg-slate-950 text-sky-500 focus:ring-sky-500 focus:ring-offset-slate-900"
                />
                Anno {year}
              </label>
            ))}
          </div>
          <div className="flex gap-2">
            <button
              onClick={() => setIsOpen(false)}
              className="flex-1 rounded-full border border-white/10 px-3 py-1.5 text-xs text-slate-300 transition hover:bg-white/10"
            >
              Annulla
            </button>
            <button
              onClick={handleExport}
              className="flex-1 rounded-full bg-sky-500 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-sky-400"
            >
              Conferma
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default function Home() {
  const { data: session, status } = useSession();
  const [currentUser, setCurrentUser] = useState<PlannerUser | null>(null);

  useEffect(() => {
    if (session?.user?.email) {
      hashString(session.user.email).then((hash) => {
        setCurrentUser({
          emailHash: hash,
          name: session.user?.name ?? null,
          image: session.user?.image ?? null,
        });
      });
    } else {
      setCurrentUser(null);
    }
  }, [session?.user?.email, session?.user?.name, session?.user?.image]);

  const [snapshot, setSnapshot] = useState<Snapshot>({
    subjects: [],
    basePlanSubjects: [],
    unassignedSubjects: [],
    basePlanGroups: [],
    alternatives: [],
    podium: [],
  });
  const [subjectName, setSubjectName] = useState("");
  const [courseYear, setCourseYear] = useState("1");
  const [semester, setSemester] = useState("1");
  const [cfu, setCfu] = useState("");
  const [rationale, setRationale] = useState("");
  const [alternativeDraftIds, setAlternativeDraftIds] = useState<string[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isPending, startTransition] = useTransition();

  const [editingSubjectId, setEditingSubjectId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editYear, setEditYear] = useState("");
  const [editSemester, setEditSemester] = useState("");
  const [editCfu, setEditCfu] = useState("");

  const startEditing = (subject: Subject) => {
    setEditingSubjectId(subject.id);
    setEditName(subject.name);
    setEditYear(String(subject.courseYear));
    setEditSemester(subject.semester);
    setEditCfu(String(subject.cfu));
  };

  const cancelEditing = () => {
    setEditingSubjectId(null);
  };

  const saveEdit = () => {
    if (!editingSubjectId) return;
    runMutation(async () => {
      await editSubjectRecord(
        editingSubjectId,
        editName,
        Number(editYear),
        editSemester,
        Number(editCfu),
      );
      setEditingSubjectId(null);
    });
  };

  useEffect(() => {
    let cancelled = false;

    loadSnapshot(currentUser?.emailHash ?? null)
      .then((nextSnapshot) => {
        if (!cancelled) {
          setSnapshot(nextSnapshot);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setErrorMessage(
            error instanceof Error ? error.message : "Errore nel caricamento.",
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [currentUser?.emailHash]);

  const handleAlternativeDraftMove = (
    subjectId: string,
    direction: "up" | "down",
  ) => {
    setAlternativeDraftIds((current) => {
      const index = current.indexOf(subjectId);
      if (index < 0) return current;
      const targetIndex = direction === "up" ? index - 1 : index + 1;
      if (targetIndex < 0 || targetIndex >= current.length) return current;
      const next = [...current];
      [next[index], next[targetIndex]] = [next[targetIndex], next[index]];
      return next;
    });
  };

  const handleAlternativeDraftRemove = (subjectId: string) => {
    setAlternativeDraftIds((current) =>
      current.filter((id) => id !== subjectId),
    );
  };

  const handleAlternativeDraftAdd = (subjectId: string) => {
    setAlternativeDraftIds((current) => [...current, subjectId]);
  };

  const draftOrderedSubjects = alternativeDraftIds
    .map((id) => snapshot.basePlanSubjects.find((s) => s.id === id))
    .filter(Boolean) as Subject[];

  const alternativeUnassignedSubjects = snapshot.basePlanSubjects.filter(
    (subject) => !alternativeDraftIds.includes(subject.id),
  );

  const draftGroups = groupSubjects(draftOrderedSubjects);

  const runMutation = (callback: () => Promise<void>) => {
    startTransition(async () => {
      try {
        setErrorMessage(null);
        await callback();
        const nextSnapshot = await loadSnapshot(currentUser?.emailHash ?? null);
        setSnapshot(nextSnapshot);
      } catch (error: unknown) {
        setErrorMessage(
          error instanceof Error ? error.message : "Operazione non riuscita.",
        );
      }
    });
  };

  const canEdit =
    currentUser?.emailHash ===
    "2230051a0c5dffb3ece41c49be01356ba25953d96beaba616120dcfa9fe7d1c6";

  const subjectsByYear = Array.from(
    snapshot.subjects
      .reduce((acc, subject) => {
        const list = acc.get(subject.courseYear) || [];
        list.push(subject);
        acc.set(subject.courseYear, list);
        return acc;
      }, new Map<number, Subject[]>())
      .entries(),
  ).sort((a, b) => a[0] - b[0]);

  return (
    <div className="min-h-screen bg-[radial-gradient(circle_at_top,#1d4ed8_0%,#0f172a_45%,#020617_100%)]">
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-8 px-6 py-8 lg:px-8">
        <header className="rounded-[32px] border border-white/10 bg-white/8 p-6 shadow-2xl shadow-sky-950/30 backdrop-blur">
          <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
            <div className="max-w-3xl space-y-4">
              <span className="inline-flex rounded-full border border-sky-300/30 bg-sky-400/10 px-3 py-1 text-xs font-semibold uppercase tracking-[0.25em] text-sky-200">
                Exam Planner
              </span>
              <div className="space-y-3">
                <h1 className="text-4xl font-semibold tracking-tight text-white sm:text-5xl">
                  Gestisci esami, gruppi da tre e proposte collaborative.
                </h1>
                <p className="max-w-2xl text-base leading-7 text-slate-200 sm:text-lg">
                  consigliami pure come dovrei organizzare la mia vita
                  scolastica! attualmente la mia ideea è dividere il pogramma in
                  gruppi di esami da 3 esami con al massimo due esami
                  "difficili" e uno semplice per smorzare
                </p>
              </div>
            </div>
            <div className="flex flex-col items-start gap-3 rounded-3xl border border-white/10 bg-slate-950/40 p-5 text-sm text-slate-200">
              <span>
                {currentUser
                  ? `Connesso come ${currentUser.name ?? "Utente"}`
                  : status === "loading"
                    ? "Verifica sessione in corso..."
                    : "Accedi con Google per modificare i parquet condivisi."}
              </span>
              {currentUser ? (
                <button
                  type="button"
                  className="rounded-full bg-white px-4 py-2 font-medium text-slate-950 transition hover:bg-sky-100"
                  onClick={() => signOut({ callbackUrl: "/" })}
                >
                  Esci
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => signIn("google")}
                  className="flex items-center justify-center gap-3 rounded-[4px] bg-white px-3 py-2 text-[14px] font-medium text-[#3c4043] shadow-[0_1px_2px_0_rgba(60,64,67,0.3),0_1px_3px_1px_rgba(60,64,67,0.15)] transition-colors hover:bg-[#f8fafc] focus:outline-none focus:ring-2 focus:ring-[#4285f4] focus:ring-offset-1 active:bg-[#f1f5f9]"
                >
                  <svg
                    version="1.1"
                    xmlns="http://www.w3.org/2000/svg"
                    viewBox="0 0 48 48"
                    className="h-[18px] w-[18px]"
                  >
                    <g>
                      <path
                        fill="#EA4335"
                        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                      ></path>
                      <path
                        fill="#4285F4"
                        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                      ></path>
                      <path
                        fill="#FBBC05"
                        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                      ></path>
                      <path
                        fill="#34A853"
                        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                      ></path>
                      <path fill="none" d="M0 0h48v48H0z"></path>
                    </g>
                  </svg>
                  <span>Accedi con Google</span>
                </button>
              )}
            </div>
          </div>
          <div className="mt-6 grid gap-4 md:grid-cols-3">
            {[
              {
                label: "Materie totali",
                value: snapshot.subjects.length,
                helper: "Catalogo complessivo",
              },
              {
                label: "Nel piano base",
                value: snapshot.basePlanSubjects.length,
                helper: "Spezzate in gruppi da tre",
              },
              {
                label: "Alternative",
                value: snapshot.alternatives.length,
                helper: "Schedule votabili",
              },
            ].map((stat) => (
              <article
                key={stat.label}
                className="rounded-3xl border border-white/10 bg-slate-950/35 p-5"
              >
                <p className="text-sm text-slate-300">{stat.label}</p>
                <p className="mt-2 text-3xl font-semibold text-white">
                  {stat.value}
                </p>
                <p className="mt-1 text-sm text-slate-400">{stat.helper}</p>
              </article>
            ))}
          </div>
        </header>

        {errorMessage ? (
          <div className="rounded-2xl border border-rose-400/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-100">
            {errorMessage}
          </div>
        ) : null}

        <main className="grid gap-8 xl:grid-cols-[1.1fr_0.9fr]">
          <section className="space-y-8">
            <article className="rounded-[28px] border border-white/10 bg-white/8 p-6 backdrop-blur">
              <h2 className="text-2xl font-semibold text-white">
                1. Aggiungi materie
              </h2>
              <form
                className="mt-6 grid gap-4 md:grid-cols-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!canEdit) {
                    setErrorMessage(
                      "Solo l'amministratore può aggiungere materie.",
                    );
                    return;
                  }
                  runMutation(async () => {
                    await addSubjectRecord(
                      subjectName,
                      Number(courseYear),
                      semester,
                      Number(cfu),
                    );
                    setSubjectName("");
                    setCourseYear("1");
                    setSemester("1");
                    setCfu("");
                  });
                }}
              >
                <label className="md:col-span-4 lg:col-span-2">
                  <span className="mb-2 block text-sm text-slate-300">
                    Materia
                  </span>
                  <input
                    value={subjectName}
                    onChange={(event) => setSubjectName(event.target.value)}
                    required
                    className="w-full rounded-2xl border border-white/10 bg-slate-950/50 px-4 py-3 text-white outline-none focus:border-sky-300"
                  />
                </label>
                <label>
                  <span className="mb-2 block text-sm text-slate-300">
                    Anno
                  </span>
                  <input
                    value={courseYear}
                    onChange={(event) => setCourseYear(event.target.value)}
                    required
                    type="number"
                    min="1"
                    className="w-full rounded-2xl border border-white/10 bg-slate-950/50 px-4 py-3 text-white outline-none focus:border-sky-300"
                  />
                </label>
                <label>
                  <span className="mb-2 block text-sm text-slate-300">
                    Semestre
                  </span>
                  <input
                    value={semester}
                    onChange={(event) => setSemester(event.target.value)}
                    required
                    type="text"
                    className="w-full rounded-2xl border border-white/10 bg-slate-950/50 px-4 py-3 text-white outline-none focus:border-sky-300"
                    placeholder="es. 1/2"
                  />
                </label>
                <label>
                  <span className="mb-2 block text-sm text-slate-300">CFU</span>
                  <input
                    value={cfu}
                    onChange={(event) => setCfu(event.target.value)}
                    required
                    min="0"
                    type="number"
                    className="w-full rounded-2xl border border-white/10 bg-slate-950/50 px-4 py-3 text-white outline-none focus:border-sky-300"
                  />
                </label>
                <div className="md:col-span-4 lg:col-span-5 flex items-center justify-between gap-3">
                  <p className="text-sm text-slate-400">
                    {canEdit
                      ? "Le modifiche vengono esportate di nuovo in parquet."
                      : "Solo l'amministratore può aggiungere o modificare le materie e il piano base."}
                  </p>
                  <button
                    type="submit"
                    disabled={!canEdit || isPending}
                    className="rounded-full bg-sky-400 px-5 py-2.5 font-medium text-slate-950 transition hover:bg-sky-300 disabled:cursor-not-allowed disabled:bg-slate-600 disabled:text-slate-300"
                  >
                    Aggiungi materia
                  </button>
                </div>
              </form>
              <div className="mt-6 space-y-6">
                {subjectsByYear.map(([year, yearSubjects]) => (
                  <div key={year}>
                    <h3 className="mb-3 text-lg font-medium text-white">
                      Anno {year}
                    </h3>
                    <div className="grid gap-3 md:grid-cols-2">
                      {yearSubjects.map((subject) => {
                        if (editingSubjectId === subject.id) {
                          return (
                            <div
                              key={subject.id}
                              className="rounded-2xl border border-sky-400/50 bg-slate-950/50 p-4 space-y-3"
                            >
                              <input
                                value={editName}
                                onChange={(e) => setEditName(e.target.value)}
                                placeholder="Nome materia"
                                className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-sm text-white outline-none focus:border-sky-300"
                              />
                              <div className="flex gap-2">
                                <input
                                  type="number"
                                  min="1"
                                  value={editYear}
                                  onChange={(e) => setEditYear(e.target.value)}
                                  placeholder="Anno"
                                  className="w-1/3 rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-sm text-white outline-none focus:border-sky-300"
                                />
                                <input
                                  value={editSemester}
                                  onChange={(e) =>
                                    setEditSemester(e.target.value)
                                  }
                                  placeholder="Sem."
                                  className="w-1/3 rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-sm text-white outline-none focus:border-sky-300"
                                />
                                <input
                                  type="number"
                                  min="0"
                                  value={editCfu}
                                  onChange={(e) => setEditCfu(e.target.value)}
                                  placeholder="CFU"
                                  className="w-1/3 rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-sm text-white outline-none focus:border-sky-300"
                                />
                              </div>
                              <div className="flex justify-end gap-2 pt-1">
                                <button
                                  type="button"
                                  onClick={cancelEditing}
                                  className="rounded-full border border-white/10 px-3 py-1.5 text-xs text-slate-300 hover:bg-white/10"
                                >
                                  Annulla
                                </button>
                                <button
                                  type="button"
                                  onClick={saveEdit}
                                  disabled={
                                    isPending ||
                                    !editName ||
                                    !editYear ||
                                    editCfu === ""
                                  }
                                  className="rounded-full bg-sky-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-400 disabled:opacity-50"
                                >
                                  Salva
                                </button>
                              </div>
                            </div>
                          );
                        }

                        return (
                          <div
                            key={subject.id}
                            className="rounded-2xl border border-white/10 bg-slate-950/35 p-4 group"
                          >
                            <div className="flex items-start justify-between gap-3">
                              <div>
                                <h3 className="font-medium text-white">
                                  {subject.name}
                                </h3>
                                <p className="mt-1 text-sm text-slate-300">
                                  Anno {subject.courseYear} • Sem.{" "}
                                  {subject.semester} • {subject.cfu} CFU
                                </p>
                              </div>
                              <div className="flex flex-col items-end gap-2">
                                <span className="rounded-full border border-white/10 px-2.5 py-1 text-[10px] uppercase tracking-wider text-slate-300">
                                  {snapshot.basePlanSubjects.some(
                                    (item) => item.id === subject.id,
                                  )
                                    ? "Nel piano"
                                    : "Disponibile"}
                                </span>
                                {canEdit && (
                                  <button
                                    type="button"
                                    onClick={() => startEditing(subject)}
                                    className="text-xs text-sky-400 opacity-0 transition-opacity group-hover:opacity-100"
                                  >
                                    Modifica
                                  </button>
                                )}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
                {!snapshot.subjects.length && !isLoading ? (
                  <p className="rounded-2xl border border-dashed border-white/10 bg-slate-950/20 p-5 text-sm text-slate-400">
                    Nessuna materia presente.
                  </p>
                ) : null}
              </div>
            </article>

            <article className="rounded-[28px] border border-white/10 bg-white/8 p-6 backdrop-blur">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <h2 className="text-2xl font-semibold text-white">
                  2. Piano base di studi
                </h2>
                {canEdit && snapshot.basePlanGroups.length > 0 && (
                  <ExportButton
                    title="Piano base di studi"
                    author="Amministratore"
                    groups={snapshot.basePlanGroups}
                    availableYears={Array.from(
                      new Set(
                        snapshot.basePlanSubjects.map((s) => s.courseYear),
                      ),
                    ).sort((a, b) => a - b)}
                  />
                )}
              </div>
              <div className="mt-6 grid gap-6 lg:grid-cols-[1.25fr_0.75fr]">
                <div className="space-y-4">
                  {snapshot.basePlanGroups.map((group) => (
                    <div
                      key={group.index}
                      className="rounded-3xl border border-white/10 bg-slate-950/35 p-5"
                    >
                      <div className="mb-4 flex items-center justify-between">
                        <h3 className="text-lg font-semibold text-white">
                          Gruppo {group.index}
                        </h3>
                        <span className="text-xs uppercase tracking-[0.2em] text-slate-400">
                          max 3 esami
                        </span>
                      </div>
                      <div className="space-y-3">
                        {group.subjects.map((subject) => {
                          const absoluteIndex =
                            snapshot.basePlanSubjects.findIndex(
                              (item) => item.id === subject.id,
                            );
                          return (
                            <div
                              key={subject.id}
                              className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-slate-900/70 px-4 py-3"
                            >
                              <div>
                                <p className="font-medium text-white">
                                  {subject.name}
                                </p>
                                <p className="mt-1 text-sm text-slate-300">
                                  Anno {subject.courseYear} • Sem.{" "}
                                  {subject.semester} • {subject.cfu} CFU
                                </p>
                              </div>
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  disabled={
                                    !canEdit || isPending || absoluteIndex === 0
                                  }
                                  onClick={() =>
                                    runMutation(() =>
                                      moveBasePlanSubject(subject.id, "up"),
                                    )
                                  }
                                  className="rounded-full border border-white/10 px-3 py-1.5 text-sm text-slate-200 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
                                >
                                  Su
                                </button>
                                <button
                                  type="button"
                                  disabled={
                                    !canEdit ||
                                    isPending ||
                                    absoluteIndex ===
                                      snapshot.basePlanSubjects.length - 1
                                  }
                                  onClick={() =>
                                    runMutation(() =>
                                      moveBasePlanSubject(subject.id, "down"),
                                    )
                                  }
                                  className="rounded-full border border-white/10 px-3 py-1.5 text-sm text-slate-200 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
                                >
                                  Giu
                                </button>
                                <button
                                  type="button"
                                  disabled={!canEdit || isPending}
                                  onClick={() =>
                                    runMutation(() =>
                                      removeFromBasePlan(subject.id),
                                    )
                                  }
                                  className="rounded-full border border-rose-400/20 px-3 py-1.5 text-sm text-rose-100 transition hover:bg-rose-500/10 disabled:cursor-not-allowed disabled:opacity-40"
                                >
                                  Rimuovi
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                  {!snapshot.basePlanGroups.length && !isLoading ? (
                    <div className="rounded-3xl border border-dashed border-white/10 bg-slate-950/20 p-5 text-sm text-slate-400">
                      Nessun esame nel piano base.
                    </div>
                  ) : null}
                </div>
                <div className="rounded-3xl border border-white/10 bg-slate-950/35 p-5">
                  <h3 className="text-lg font-semibold text-white">
                    Materie non assegnate
                  </h3>
                  <div className="mt-4 space-y-3">
                    {snapshot.unassignedSubjects.map((subject) => (
                      <div
                        key={subject.id}
                        className="rounded-2xl border border-white/10 bg-slate-900/65 p-4"
                      >
                        <p className="font-medium text-white">{subject.name}</p>
                        <p className="mt-1 text-sm text-slate-300">
                          Anno {subject.courseYear} • Sem. {subject.semester} •{" "}
                          {subject.cfu} CFU
                        </p>
                        <button
                          type="button"
                          disabled={!canEdit || isPending}
                          onClick={() =>
                            runMutation(() => appendToBasePlan(subject.id))
                          }
                          className="mt-3 rounded-full bg-sky-400 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-sky-300 disabled:cursor-not-allowed disabled:bg-slate-600 disabled:text-slate-300"
                        >
                          Aggiungi al piano
                        </button>
                      </div>
                    ))}
                    {!snapshot.unassignedSubjects.length && !isLoading ? (
                      <p className="text-sm text-slate-400">
                        Tutte le materie sono gia nel piano base.
                      </p>
                    ) : null}
                  </div>
                </div>
              </div>
            </article>
          </section>

          <aside className="space-y-8">
            {!canEdit && (
              <article className="rounded-[28px] border border-white/10 bg-white/8 p-6 backdrop-blur">
                <h2 className="text-2xl font-semibold text-white">
                  3. Schedule alternativa
                </h2>
                <p className="mt-2 text-sm text-slate-300">
                  Dai un ordine diverso agli esami del piano base e spiega il
                  motivo.
                </p>
                <form
                  className="mt-6 space-y-5"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!currentUser) {
                      setErrorMessage(
                        "Effettua il login con Google per proporre una schedule.",
                      );
                      return;
                    }

                    if (
                      alternativeDraftIds.length !==
                      snapshot.basePlanSubjects.length
                    ) {
                      setErrorMessage(
                        "Devi assegnare tutte le materie del piano base alla schedule alternativa.",
                      );
                      return;
                    }

                    runMutation(async () => {
                      await submitAlternative(
                        currentUser,
                        rationale,
                        draftOrderedSubjects.map((subject) => subject.id),
                      );
                      setRationale("");
                      setAlternativeDraftIds([]);
                    });
                  }}
                >
                  <label>
                    <span className="mb-2 block text-sm text-slate-300">
                      Motivazione
                    </span>
                    <textarea
                      value={rationale}
                      onChange={(event) => setRationale(event.target.value)}
                      required
                      rows={4}
                      className="w-full rounded-3xl border border-white/10 bg-slate-950/50 px-4 py-3 text-white outline-none placeholder:text-slate-500 focus:border-sky-300"
                      placeholder="Esempio: metto prima gli esami matematici per continuita di studio."
                    />
                  </label>

                  <div className="mt-6 grid gap-6 lg:grid-cols-[1.25fr_0.75fr]">
                    <div className="space-y-4">
                      {draftGroups.map((group) => (
                        <div
                          key={group.index}
                          className="rounded-3xl border border-white/10 bg-slate-950/35 p-5"
                        >
                          <div className="mb-4 flex items-center justify-between">
                            <h3 className="text-lg font-semibold text-white">
                              Gruppo {group.index}
                            </h3>
                            <span className="text-xs uppercase tracking-[0.2em] text-slate-400">
                              max 3 esami
                            </span>
                          </div>
                          <div className="space-y-3">
                            {group.subjects.map((subject) => {
                              const absoluteIndex = alternativeDraftIds.indexOf(
                                subject.id,
                              );
                              return (
                                <div
                                  key={subject.id}
                                  className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-slate-900/70 px-4 py-3"
                                >
                                  <div>
                                    <p className="font-medium text-white">
                                      {subject.name}
                                    </p>
                                    <p className="mt-1 text-sm text-slate-300">
                                      Anno {subject.courseYear} • Sem.{" "}
                                      {subject.semester} • {subject.cfu} CFU
                                    </p>
                                  </div>
                                  <div className="flex items-center gap-2">
                                    <button
                                      type="button"
                                      disabled={absoluteIndex === 0}
                                      onClick={() =>
                                        handleAlternativeDraftMove(
                                          subject.id,
                                          "up",
                                        )
                                      }
                                      className="rounded-full border border-white/10 px-3 py-1.5 text-sm text-slate-200 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
                                    >
                                      Su
                                    </button>
                                    <button
                                      type="button"
                                      disabled={
                                        absoluteIndex ===
                                        alternativeDraftIds.length - 1
                                      }
                                      onClick={() =>
                                        handleAlternativeDraftMove(
                                          subject.id,
                                          "down",
                                        )
                                      }
                                      className="rounded-full border border-white/10 px-3 py-1.5 text-sm text-slate-200 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
                                    >
                                      Giu
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        handleAlternativeDraftRemove(subject.id)
                                      }
                                      className="rounded-full border border-rose-400/20 px-3 py-1.5 text-sm text-rose-100 transition hover:bg-rose-500/10"
                                    >
                                      Rimuovi
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                      {!draftGroups.length && (
                        <div className="rounded-3xl border border-dashed border-white/10 bg-slate-950/20 p-5 text-sm text-slate-400">
                          Nessun esame assegnato alla schedule alternativa.
                        </div>
                      )}
                    </div>

                    <div className="rounded-3xl border border-white/10 bg-slate-950/35 p-5 h-fit">
                      <h3 className="text-lg font-semibold text-white">
                        Materie non assegnate
                      </h3>
                      <div className="mt-4 space-y-3">
                        {alternativeUnassignedSubjects.map((subject) => (
                          <div
                            key={subject.id}
                            className="rounded-2xl border border-white/10 bg-slate-900/65 p-4"
                          >
                            <p className="font-medium text-white">
                              {subject.name}
                            </p>
                            <p className="mt-1 text-sm text-slate-300">
                              Anno {subject.courseYear} • Sem.{" "}
                              {subject.semester} • {subject.cfu} CFU
                            </p>
                            <button
                              type="button"
                              onClick={() =>
                                handleAlternativeDraftAdd(subject.id)
                              }
                              className="mt-3 rounded-full bg-sky-400 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-sky-300"
                            >
                              Aggiungi alla schedule
                            </button>
                          </div>
                        ))}
                        {!alternativeUnassignedSubjects.length && (
                          <p className="text-sm text-slate-400">
                            Tutte le materie sono gia state assegnate.
                          </p>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                    <button
                      type="submit"
                      disabled={
                        !currentUser ||
                        alternativeDraftIds.length !==
                          snapshot.basePlanSubjects.length ||
                        isPending
                      }
                      className="w-full rounded-full bg-white px-5 py-3 font-medium text-slate-950 transition hover:bg-sky-100 disabled:cursor-not-allowed disabled:bg-slate-600 disabled:text-slate-300"
                    >
                      Invia schedule alternativa
                    </button>
                    {draftGroups.length > 0 && (
                      <ExportButton
                        title="Bozza Schedule Alternativa"
                        author={currentUser?.name ?? "Utente"}
                        groups={draftGroups}
                        availableYears={Array.from(
                          new Set(
                            draftGroups
                              .flatMap((g) => g.subjects)
                              .map((s) => s.courseYear),
                          ),
                        ).sort((a, b) => a - b)}
                      />
                    )}
                  </div>
                </form>
              </article>
            )}

            <article className="rounded-[28px] border border-white/10 bg-white/8 p-6 backdrop-blur">
              <h2 className="text-2xl font-semibold text-white">4. Podio</h2>
              <div className="mt-5 grid gap-3">
                {snapshot.podium.map((schedule, index) => (
                  <div
                    key={schedule.id}
                    className="rounded-3xl border border-white/10 bg-slate-950/40 p-4"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <p className="text-sm uppercase tracking-[0.18em] text-amber-300">
                          #{index + 1}
                        </p>
                        <p className="mt-1 font-medium text-white">
                          {schedule.authorName ?? "Utente Anonimo"}
                        </p>
                      </div>
                      <div className="rounded-full bg-emerald-400/15 px-3 py-1 text-sm font-medium text-emerald-200">
                        {schedule.score >= 0
                          ? `+${schedule.score}`
                          : schedule.score}
                      </div>
                    </div>
                    <p className="mt-3 text-sm text-slate-200">
                      {schedule.rationale}
                    </p>
                  </div>
                ))}
                {!snapshot.podium.length && !isLoading ? (
                  <p className="rounded-2xl border border-dashed border-white/10 bg-slate-950/20 p-4 text-sm text-slate-400">
                    Nessuna proposta votata per ora.
                  </p>
                ) : null}
              </div>
            </article>

            <article className="rounded-[28px] border border-white/10 bg-white/8 p-6 backdrop-blur">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <h2 className="text-2xl font-semibold text-white">
                    5. Votazioni
                  </h2>
                  <p className="mt-2 text-sm text-slate-300">
                    Upvote e downvote sulle schedule alternative.
                  </p>
                </div>
                {isLoading ? (
                  <span className="text-sm text-slate-400">Caricamento...</span>
                ) : null}
              </div>
              <div className="mt-6 space-y-4">
                {snapshot.alternatives.map((schedule) => (
                  <div
                    key={schedule.id}
                    className="rounded-3xl border border-white/10 bg-slate-950/40 p-5"
                  >
                    <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                      <div className="space-y-2">
                        <p className="text-sm text-slate-400">
                          Proposta da{" "}
                          <span className="text-slate-200">
                            {schedule.authorName ?? "Utente Anonimo"}
                          </span>
                        </p>
                        <p className="text-sm text-slate-400">
                          {formatDate(schedule.createdAt)}
                        </p>
                        <p className="text-base leading-7 text-slate-100">
                          {schedule.rationale}
                        </p>
                      </div>
                      <div className="flex flex-col items-start gap-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <div className="rounded-full bg-white/10 px-4 py-2 text-sm text-white">
                            Score{" "}
                            {schedule.score >= 0
                              ? `+${schedule.score}`
                              : schedule.score}
                          </div>
                          <ExportButton
                            title="Schedule Alternativa"
                            author={schedule.authorName ?? "Utente Anonimo"}
                            groups={schedule.groups}
                            availableYears={Array.from(
                              new Set(
                                schedule.groups
                                  .flatMap((g) => g.subjects)
                                  .map((s) => s.courseYear),
                              ),
                            ).sort((a, b) => a - b)}
                          />
                        </div>
                        <div className="flex gap-2">
                          <button
                            type="button"
                            disabled={!currentUser || isPending}
                            onClick={() =>
                              runMutation(() =>
                                voteAlternative(
                                  schedule.id,
                                  currentUser!.emailHash,
                                  1,
                                ),
                              )
                            }
                            className={clsx(
                              "rounded-full px-3 py-1.5 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50",
                              schedule.currentUserVote === 1
                                ? "bg-emerald-400 text-slate-950"
                                : "border border-white/10 text-slate-100 hover:bg-white/10",
                            )}
                          >
                            Upvote ({schedule.upvotes})
                          </button>
                          <button
                            type="button"
                            disabled={!currentUser || isPending}
                            onClick={() =>
                              runMutation(() =>
                                voteAlternative(
                                  schedule.id,
                                  currentUser!.emailHash,
                                  -1,
                                ),
                              )
                            }
                            className={clsx(
                              "rounded-full px-3 py-1.5 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50",
                              schedule.currentUserVote === -1
                                ? "bg-rose-400 text-slate-950"
                                : "border border-white/10 text-slate-100 hover:bg-white/10",
                            )}
                          >
                            Downvote ({schedule.downvotes})
                          </button>
                        </div>
                      </div>
                    </div>
                    <div className="mt-5 grid gap-3 md:grid-cols-2">
                      {schedule.groups.map((group) => (
                        <div
                          key={`${schedule.id}-${group.index}`}
                          className="rounded-2xl border border-white/10 bg-slate-900/65 p-4"
                        >
                          <p className="text-sm font-medium uppercase tracking-[0.16em] text-sky-200">
                            Gruppo {group.index}
                          </p>
                          <div className="mt-3 space-y-2">
                            {group.subjects.map((subject) => (
                              <div
                                key={subject.id}
                                className="rounded-2xl bg-slate-950/60 px-3 py-2"
                              >
                                <p className="font-medium text-white">
                                  {subject.name}
                                </p>
                                <p className="text-sm text-slate-300">
                                  {subject.courseYear} anno • {subject.cfu} CFU
                                </p>
                              </div>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
                {!snapshot.alternatives.length && !isLoading ? (
                  <p className="rounded-2xl border border-dashed border-white/10 bg-slate-950/20 p-5 text-sm text-slate-400">
                    Nessuna schedule alternativa presente.
                  </p>
                ) : null}
              </div>
            </article>
          </aside>
        </main>
      </div>
    </div>
  );
}
