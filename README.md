# Exam Planner

Piattaforma Next.js per gestire esami universitari con:

- materie con nome, anno di corso e CFU
- piano base ordinato e diviso automaticamente in gruppi da tre
- login Google
- schedule alternative con motivazione obbligatoria
- upvote, downvote e podio delle proposte migliori
- persistenza su file parquet gestiti nel browser con `DuckDB-WASM`

## Stack

- Next.js 16 App Router
- React 19
- Tailwind CSS 4
- `next-auth`
- `@duckdb/duckdb-wasm`
- `@aws-sdk/client-s3`

## Avvio locale

1. Copia `.env.example` in `.env.local`
2. Configura Google OAuth in Google Cloud Console
3. Configura le credenziali AWS, il nome del bucket S3 e la cartella in `.env.local` (`AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_S3_BUCKET`, `AWS_S3_FOLDER`)
4. Usa come callback `http://localhost:3000/api/auth/callback/google`
5. Avvia:

```bash
pnpm install
pnpm dev
```

Apri [http://localhost:3000](http://localhost:3000).

## Modello dati

L'app salva cinque file parquet in `storage/`:

- `subjects.parquet`
- `base_schedule_items.parquet`
- `alternative_schedules.parquet`
- `alternative_schedule_items.parquet`
- `votes.parquet`

Il browser carica questi file, esegue query e mutazioni con DuckDB-WASM e poi li riesporta tramite le route `app/api/storage/[name]`, che fungono da proxy per salvare e leggere i file da un **Bucket AWS S3**.
