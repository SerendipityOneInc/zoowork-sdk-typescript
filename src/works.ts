import type { ArtifactRecord } from './client.js'

/** Page-number pagination. The API defaults to page 1 and a limit of 50 (max 100). */
export interface WorkPageOptions {
  page?: number
  limit?: number
}

export interface WorkSummary {
  work_id: string
  agent_id: string
  kind: 'html' | 'markdown' | (string & {})
  head_version: number
  version_count: number
  title: string
  public: boolean
  /** Omitted while the Work is private. Treat this URL as a bearer capability. */
  latest_url?: string
  created_at: string
  updated_at: string
  [k: string]: unknown
}

export interface WorkDetail extends WorkSummary {
  head: WorkVersion
}

export interface WorkVersion {
  work_id: string
  version: number
  title: string
  base_version: number | null
  op: 'create' | 'edit' | 'restore' | (string & {})
  actor_uid: string
  created_at: string
  artifact: ArtifactRecord
  [k: string]: unknown
}

export interface WorkPage {
  works: WorkSummary[]
  page: number
  has_more: boolean
  [k: string]: unknown
}

export interface WorkVersionPage {
  versions: WorkVersion[]
  page: number
  has_more: boolean
  [k: string]: unknown
}

/** Reuse the same request_id if retrying a restore. Restore appends a new version. */
export interface WorkRestoreInput {
  version: number
  request_id: string
}

export interface WorkRef {
  work_id: string
  version: number
  title: string
  artifact_id: string
}

/** Existing public Artifact reference carried in output events and tool details. */
export interface PublishedArtifactRef {
  artifactId: string
  fileName: string
  contentType: string
  size: number
  sha256: string
  url: string
}

/** Private Artifact reference from an isolated Session's tool result. */
export interface SessionArtifactRef extends Omit<PublishedArtifactRef, 'url'> {
  visibility: 'session'
}

/** JSON in the successful artifact_publish tool result's text block. */
export interface ArtifactPublishReceipt extends Omit<PublishedArtifactRef, 'url'> {
  status: 'published'
  url?: string | null
  visibility?: 'session'
  note?: string
  work_id?: string
  version?: number
  latest_url?: string | null
  [k: string]: unknown
}

/** Metadata of an artifact_publish result. Legacy publications omit workRef. */
export interface ArtifactPublishDetails {
  workRef?: WorkRef
  publishedArtifact?: PublishedArtifactRef
  sessionArtifact?: SessionArtifactRef
  [k: string]: unknown
}

interface DraftUpdateBase {
  type: 'draft.updated'
  draft_id: string
  path: string
  /** Draft sequence. Independent of the durable session event sequence. */
  seq: number
  revision: string
  [k: string]: unknown
}

export interface DraftSnapshotNotice extends DraftUpdateBase {
  kind: 'snapshot'
}

export interface DraftSkippedNotice extends DraftUpdateBase {
  kind: 'skipped'
  reason: 'too_large' | 'capacity' | (string & {})
}

export type DraftUpdate = DraftSnapshotNotice | DraftSkippedNotice

export interface DraftSnapshot extends DraftSnapshotNotice {
  content: string
}

/** A skip can leave the last successfully captured snapshot readable. */
export type DraftRead = DraftSnapshot | (DraftSkippedNotice & { snapshot: DraftSnapshot })
