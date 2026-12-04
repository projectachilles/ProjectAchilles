// Type definitions for F0RT1KA security tests

export interface TestMetadata {
  uuid: string;
  name: string;
  category?: string;           // Category folder: cyber-hygiene, intel-driven, etc.
  subcategory?: string;        // More specific classification
  techniques: string[];        // MITRE ATT&CK techniques (T1xxx)
  tactics?: string[];          // MITRE ATT&CK tactics (TA00xx)
  target?: string[];            // Target platforms: windows-endpoint, linux-server, entra-id, etc.
  complexity?: string;         // Test complexity: low, medium, high
  threatActor?: string;        // Associated threat actor (if any)
  createdDate?: string;
  version?: string;
  author?: string;             // Test author
  unit?: string;               // Test unit identifier
  score?: number;
  scoreBreakdown?: ScoreBreakdown;
  validatorDescriptions?: Record<string, string>; // bundle tests: validator name → description
  isMultiStage: boolean;
  stages: StageInfo[];
  description?: string;
  tags?: string[];             // Additional tags for filtering
  integrations?: string[];     // Required integrations (e.g. 'azure')
  lastModifiedDate?: string;   // ISO 8601 date from Git history
  lastCommitMessage?: string;  // First line of last commit touching this test
  source?: 'upstream' | 'custom' | 'own'; // 'upstream' (f0_library), 'custom' (user-created) or 'own' (the organization's own repository)
  // Computed properties from API
  stageCount?: number;
  hasAttackFlow?: boolean;
  hasKillChain?: boolean;
  hasReadme?: boolean;
  hasInfoCard?: boolean;
  hasSafetyDoc?: boolean;
  hasDetectionFiles?: boolean;
  hasDefenseGuidance?: boolean;
  hasReferences?: boolean;
}

export interface SyncStatus {
  lastSyncTime: string | null;
  commitHash: string | null;
  branch: string;
  status: 'synced' | 'syncing' | 'error' | 'never_synced';
  error?: string;
  testCount?: number;
  /** Every test source, in precedence order (folder, own, main); absent on an older backend. */
  sources?: LibrarySourceStatus[];
}

export interface ScoreBreakdown {
  realWorldAccuracy?: number;
  technicalSophistication?: number;
  safetyMechanisms?: number;
  detectionOpportunities?: number;
  loggingObservability?: number;
}

export interface StageInfo {
  stageId: number;
  technique: string;
  /** Every technique the stage performs, `technique` first (backend may omit on older payloads). */
  techniques?: string[];
  name: string;
  fileName: string;
}

export interface TestFile {
  name: string;
  path: string;
  type: 'go' | 'powershell' | 'markdown' | 'html' | 'bash' | 'kql' | 'yara' | 'sigma' | 'ndjson' | 'yaml' | 'other';
  size: number;
  category: 'source' | 'documentation' | 'diagram' | 'config' | 'detection' | 'defense' | 'references' | 'other';
}

export interface TestOverview {
  expectedOutcomes?: { label: string; code?: number; text: string }[];
  safety?: string[];                    // ≤ 5 plain-text bullets
  safetySource?: string;                // file name to open for "Full safety →"
  quality?:
    | { rubric: 'v2.1'; realism: number; structure: number; validation?: string }
    | { rubric: 'legacy'; breakdown: ScoreBreakdown; validation?: string };
  detectionAudit?: { stage?: number; primitive: string; sensor: string; pattern: string }[];
  labStageOutcomes?: { stage: number; outcome: 'blocked' | 'ran' | 'error'; detail: string }[];
  primarySource?: { title: string; url?: string; publisher?: string; date?: string };
  stageBudgetsSec?: Record<number, number>;
}

export interface TestDetails extends TestMetadata {
  files: TestFile[];
  hasAttackFlow: boolean;
  attackFlowPath?: string;
  hasKillChain: boolean;
  killChainPath?: string;
  hasReadme: boolean;
  hasInfoCard: boolean;
  hasSafetyDoc: boolean;
  hasDetectionFiles: boolean;
  hasDefenseGuidance: boolean;
  hasReferences: boolean;
  overview?: TestOverview;
}

export interface FileContent {
  name: string;
  content: string;
  type: string;
  size?: number;
}

export type BuildJobStatus = 'running' | 'succeeded' | 'failed';

/** Latest build attempt for a test, tracked in memory by the backend. */
export interface BuildJob {
  status: BuildJobStatus;
  startedAt: string;
  finishedAt?: string;
  error?: string;
}

export interface BuildInfo {
  exists: boolean;
  platform?: { os: string; arch: string };
  detectedPlatform?: { os: string; arch: string };
  signed?: boolean;
  fileSize?: number;
  builtAt?: string;
  filename?: string;
  source?: 'built' | 'uploaded';
  job?: BuildJob;
}

export interface EmbedDependency {
  filename: string;
  sourceFile: string;
  exists: boolean;
  sourceBuilt: boolean;
}

export type LibrarySourceKind = 'main' | 'own' | 'folder';

/** One test library source as the sync routes describe it (precedence order: folder, own, main). */
export interface LibrarySourceStatus {
  kind: LibrarySourceKind;
  provenance: NonNullable<TestMetadata['source']>;
  url: string | null;
  branch: string | null;
  commitHash: string | null;
  lastSyncTime: string | null;
  status: 'synced' | 'syncing' | 'error' | 'never_synced';
  error: string | null;
  testCount: number;
}

export type LayoutFindingCode = 'uuid_outside_category' | 'near_category_name' | 'near_uuid_name' | 'source_root_refused';
export type TestWarningCode =
  | 'no_main_go' | 'no_metadata_header' | 'id_mismatch' | 'no_overview' | 'no_score'
  | 'kit_marker_below_min' | 'embeds_left_out';

/** `GET /api/browser/library` */
export interface LibraryReport {
  minKitVersion: number;
  /** The main library is the organization's own repository (a `TESTS_REPO_URL` other than f0_library): its findings are theirs to fix. */
  mainIsOwn: boolean;
  sources: Array<LibrarySourceStatus & {
    kitVersion: number | null;
    kitOutdated: boolean;
    layout: Array<{ code: LayoutFindingCode; path: string }>;
  }>;
  overrides: Array<{ uuid: string; name: string; winner: LibrarySourceStatus['provenance']; hidden: LibrarySourceStatus['provenance'] }>;
  problems: Array<{
    uuid: string; name: string; source: LibrarySourceStatus['provenance']; warnings: TestWarningCode[];
    buildFailure: { failedAt: string; message?: string } | null;
  }>;
}

/** `GET /api/browser/library/missing`: what refers to tests no library source lists. */
export interface MissingReport {
  schedules: Array<{ id: string; name: string | null; status: 'active' | 'paused'; testUuid: string; testName: string }>;
  campaigns: Array<{ id: string; name: string; missingTestUuids: string[] }>;
  builds: string[];
}
