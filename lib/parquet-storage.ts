import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";

export const STORAGE_FILES = [
  "subjects.parquet",
  "base_schedule_items.parquet",
  "alternative_schedules.parquet",
  "alternative_schedule_items.parquet",
  "votes.parquet",
] as const;

export type StorageFileName = (typeof STORAGE_FILES)[number];

export function isStorageFileName(value: string): value is StorageFileName {
  return (STORAGE_FILES as readonly string[]).includes(value);
}

const s3 = new S3Client({
  region: process.env.AWS_REGION || "us-east-1",
  endpoint: process.env.AWS_S3_ENDPOINT || undefined,
  forcePathStyle: process.env.AWS_S3_FORCE_PATH_STYLE === "true",
  credentials: process.env.AWS_ACCESS_KEY_ID
    ? {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
      }
    : undefined,
});

function getBucketName() {
  const bucket = process.env.AWS_S3_BUCKET;
  if (!bucket) {
    throw new Error("AWS_S3_BUCKET is not defined in environment variables.");
  }
  return bucket;
}

function getS3Key(name: string) {
  const folder = process.env.AWS_S3_FOLDER;
  if (folder) {
    // Rimuove eventuali slash finali per evitare doppi slash (es. "cartella//file.parquet")
    const cleanFolder = folder.replace(/\/+$/, "");
    return `${cleanFolder}/${name}`;
  }
  return name;
}

export async function readStorageFile(
  name: StorageFileName,
): Promise<Buffer | null> {
  try {
    const bucket = getBucketName();
    const key = getS3Key(name);
    const res = await s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: key }),
    );

    const body = res.Body;
    if (!body) {
      return null;
    }

    if (typeof (body as any).transformToByteArray === "function") {
      const byteArray = await (body as any).transformToByteArray();
      return Buffer.from(byteArray);
    }

    const stream = body as NodeJS.ReadableStream;
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) =>
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
      );
      stream.on("error", reject);
      stream.on("end", () => resolve(Buffer.concat(chunks)));
    });
  } catch (error: unknown) {
    if (
      error &&
      typeof error === "object" &&
      "name" in error &&
      error.name === "NoSuchKey"
    ) {
      return null;
    }
    console.error(`Error reading ${name} from S3:`, error);
    return null;
  }
}

export async function writeStorageFile(
  name: StorageFileName,
  content: Buffer | ArrayBuffer | Uint8Array,
): Promise<void> {
  const bucket = getBucketName();
  const key = getS3Key(name);
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: Buffer.isBuffer(content)
        ? content
        : Buffer.from(content as ArrayBuffer),
      ContentType: "application/vnd.apache.parquet",
    }),
  );
}
