// Service to extract metadata from Go source files and markdown

import * as fs from 'fs';
import * as path from 'path';
import type { TestMetadata, StageInfo, ScoreBreakdown } from '../../types/test.js';
import { FileService } from './fileService.js';

/**
 * Parse the legacy five-row score breakdown table from info-card markdown.
 * Returns an empty object when no row matches.
 */
export function parseLegacyScoreBreakdown(content: string): ScoreBreakdown {
  const breakdown: ScoreBreakdown = {};
  const rows: [keyof ScoreBreakdown, string][] = [
    ['realWorldAccuracy', 'Real-World Accuracy'],
    ['technicalSophistication', 'Technical Sophistication'],
    ['safetyMechanisms', 'Safety Mechanisms'],
    ['detectionOpportunities', 'Detection Opportunities'],
    ['loggingObservability', 'Logging & Observability'],
  ];
  for (const [key, label] of rows) {
    // Bold markers are optional: some cards use plain `| Real-World Accuracy | 2.8/3.0 |` rows.
    const m = content.match(new RegExp(`\\|\\s*(?:\\*\\*)?${label}(?:\\*\\*)?\\s*\\|\\s*(?:\\*\\*)?(\\d+(?:\\.\\d+)?)\\/(\\d+(?:\\.\\d+)?)`, 'i'));
    if (m) breakdown[key] = parseFloat(m[1]);
  }
  return breakdown;
}

/** README `**Test Score**: **n/10**` line. */
export const README_SCORE = /\*\*Test Score\*\*:\s*\*\*(\d+(?:\.\d+)?)\/10\*\*/i;
/** README `## Overview` section. */
export const README_OVERVIEW = /##\s*Overview\s*\n([\s\S]*?)(?=\n##|$)/i;
/** Info card `## Test Score: n/10` heading. */
export const INFO_CARD_SCORE = /##\s*Test Score:\s*(\d+(?:\.\d+)?)\/10/i;

const TECHNIQUE_ID = /\bT\d{4}(?:\.\d{3})?\b/g;

/** A `Stage N` heading of an info card: the techniques it names and its title. */
interface StageHeading {
  techniques: string[];
  title?: string;
}

/**
 * A stage title from a heading or comment, without the technique IDs the card
 * already shows as chips: "— Credential Access (T1003.001, T1003.002)" →
 * "Credential Access"; "T1572 Protocol Tunneling + T1021.004 SSH" →
 * "Protocol Tunneling + SSH". Undefined when nothing but IDs is left.
 */
function stageTitle(raw: string): string | undefined {
  const title = raw
    .replace(/\s*\([^)]*\bT\d{4}[^)]*\)/g, '')
    .replace(TECHNIQUE_ID, '\u0000')
    // A run of IDs and the separators between them is one gap.
    .replace(/[\s+/,&]*\u0000(?:[\s+/,&]*\u0000)*[\s+/,&]*/g, ' + ')
    .replace(/^[\s+/,&—–-]+|[\s+/,&—–-]+$/g, '')
    .replace(/\s+/g, ' ');
  return title || undefined;
}

export class MetadataExtractor {
  private static readFile(filePath: string, roots: string[]): string {
    return FileService.readFileContent(filePath, roots).content;
  }

  /**
   * Extract metadata from a Go source file header
   * Supports both legacy (5 fields) and new (12+ fields) formats
   */
  static extractFromGoFile(filePath: string, roots: string[] = [path.dirname(filePath)]): Partial<TestMetadata> {
    const content = this.readFile(filePath, roots);
    const metadata: Partial<TestMetadata> = {
      techniques: [],
      tactics: [],
      tags: [],
      integrations: [],
      isacaControlIds: [],
      cisaDomains: [],
      cobitObjectives: [],
      stages: [],
      isMultiStage: false,
    };

    // Extract from header comment block (/* ... */)
    const headerMatch = content.match(/\/\*\s*([\s\S]*?)\*\//);
    if (headerMatch) {
      const header = headerMatch[1];

      // Extract ID
      const idMatch = header.match(/ID:\s*([a-f0-9-]+)/i);
      if (idMatch) {
        metadata.uuid = idMatch[1];
      }

      // Extract NAME
      const nameMatch = header.match(/NAME:\s*(.+)/i);
      if (nameMatch) {
        metadata.name = nameMatch[1].trim();
      }

      // Extract TECHNIQUES (plural, new format) or TECHNIQUE (singular, legacy)
      const techniquesMatch = header.match(/TECHNIQUES?:\s*(.+)/i);
      if (techniquesMatch) {
        metadata.techniques = techniquesMatch[1]
          .split(',')
          .map(t => t.trim())
          .filter(t => t);
      }

      // Extract TACTICS (comma-separated)
      const tacticsMatch = header.match(/TACTICS?:\s*(.+)/i);
      if (tacticsMatch) {
        metadata.tactics = tacticsMatch[1]
          .split(',')
          .map(t => t.trim())
          .filter(t => t);
      }

      // Extract SEVERITY
      const severityMatch = header.match(/SEVERITY:\s*(\w+)/i);
      if (severityMatch) {
        metadata.severity = severityMatch[1].trim().toLowerCase();
      }

      // Extract TARGET (comma-separated list)
      const targetMatch = header.match(/TARGET:\s*(.+)/i);
      if (targetMatch) {
        metadata.target = targetMatch[1].split(',').map(t => t.trim()).filter(Boolean);
      }

      // Extract COMPLEXITY
      const complexityMatch = header.match(/COMPLEXITY:\s*(\w+)/i);
      if (complexityMatch) {
        metadata.complexity = complexityMatch[1].trim().toLowerCase();
      }

      // Extract THREAT_ACTOR
      const threatActorMatch = header.match(/THREAT_ACTOR:\s*(.+)/i);
      if (threatActorMatch) {
        const actor = threatActorMatch[1].trim();
        // Handle "N/A" or empty values
        metadata.threatActor = (actor && actor.toLowerCase() !== 'n/a') ? actor : undefined;
      }

      // Extract SUBCATEGORY
      const subcategoryMatch = header.match(/SUBCATEGORY:\s*(.+)/i);
      if (subcategoryMatch) {
        metadata.subcategory = subcategoryMatch[1].trim();
      }

      // Extract INTEGRATIONS (comma-separated)
      const integrationsMatch = header.match(/INTEGRATIONS:\s*(.+)/i);
      if (integrationsMatch) {
        metadata.integrations = integrationsMatch[1]
          .split(',')
          .map(t => t.trim().toLowerCase())
          .filter(t => t && t !== 'none');
      }

      // Extract TAGS (comma-separated)
      const tagsMatch = header.match(/TAGS:\s*(.+)/i);
      if (tagsMatch) {
        metadata.tags = tagsMatch[1]
          .split(',')
          .map(t => t.trim())
          .filter(t => t);
      }

      // Extract ISACA_CONTROLS (comma-separated ITGC-* control IDs)
      const isacaMatch = header.match(/ISACA_CONTROLS:\s*(.+)/i);
      if (isacaMatch) {
        metadata.isacaControlIds = isacaMatch[1]
          .split(',')
          .map(t => t.trim())
          .filter(t => t && t.toLowerCase() !== 'n/a');
      }

      // Extract CISA_DOMAINS (comma-separated, e.g. "D5,D2")
      const cisaMatch = header.match(/CISA_DOMAINS:\s*(.+)/i);
      if (cisaMatch) {
        metadata.cisaDomains = cisaMatch[1]
          .split(',')
          .map(t => t.trim())
          .filter(t => t && t.toLowerCase() !== 'n/a');
      }

      // Extract COBIT_OBJECTIVES (comma-separated COBIT 2019 management objectives)
      const cobitMatch = header.match(/COBIT_OBJECTIVES:\s*(.+)/i);
      if (cobitMatch) {
        metadata.cobitObjectives = cobitMatch[1]
          .split(',')
          .map(t => t.trim())
          .filter(t => t && t.toLowerCase() !== 'n/a');
      }

      // Extract AUTHOR
      const authorMatch = header.match(/AUTHOR:\s*(.+)/i);
      if (authorMatch) {
        metadata.author = authorMatch[1].trim();
      }

      // Extract CREATED date
      const createdMatch = header.match(/CREATED:\s*(.+)/i);
      if (createdMatch) {
        metadata.createdDate = createdMatch[1].trim();
      }

      // Extract UNIT (test unit identifier)
      const unitMatch = header.match(/UNIT:\s*(.+)/i);
      if (unitMatch) {
        metadata.unit = unitMatch[1].trim();
      }
    }

    // Extract from constants
    const constMatch = content.match(/const\s*\(\s*([\s\S]*?)\)/);
    if (constMatch) {
      const constants = constMatch[1];

      // Extract TEST_UUID
      const uuidMatch = constants.match(/TEST_UUID\s*=\s*"([^"]+)"/);
      if (uuidMatch && !metadata.uuid) {
        metadata.uuid = uuidMatch[1];
      }

      // Extract TEST_NAME
      const nameMatch = constants.match(/TEST_NAME\s*=\s*"([^"]+)"/);
      if (nameMatch && !metadata.name) {
        metadata.name = nameMatch[1];
      }
    }

    return metadata;
  }

  /**
   * Extract metadata from README.md file
   */
  static extractFromReadme(filePath: string, roots: string[] = [path.dirname(filePath)]): Partial<TestMetadata> {
    const content = this.readFile(filePath, roots);
    const metadata: Partial<TestMetadata> = {};

    // Extract score from header
    const scoreMatch = content.match(README_SCORE);
    if (scoreMatch) {
      metadata.score = parseFloat(scoreMatch[1]);
    }

    // Extract description from Overview section
    const overviewMatch = content.match(README_OVERVIEW);
    if (overviewMatch) {
      const overview = overviewMatch[1].trim();
      // Get first paragraph as description
      const firstParagraph = overview.split('\n\n')[0];
      metadata.description = firstParagraph.replace(/\*\*/g, '').trim();
    }

    // Extract techniques from MITRE ATT&CK Mapping section
    const techniqueMatches = content.matchAll(/\*\*(?:Stage \d+ - )?(T\d+(?:\.\d+)*)\*\*:/g);
    const techniques = Array.from(techniqueMatches, m => m[1]);
    if (techniques.length > 0) {
      metadata.techniques = techniques;
    }

    return metadata;
  }

  /**
   * Extract metadata from info card (_info.md file)
   */
  static extractFromInfoCard(filePath: string, roots: string[] = [path.dirname(filePath)]): Partial<TestMetadata> {
    const content = this.readFile(filePath, roots);
    const metadata: Partial<TestMetadata> = {
      scoreBreakdown: {},
    };

    // Extract category
    const categoryMatch = content.match(/\*\*Category\*\*:\s*(.+)/i);
    if (categoryMatch) {
      metadata.category = categoryMatch[1].trim();
    }

    // Extract severity
    const severityMatch = content.match(/\*\*Severity\*\*:\s*(\w+)/i);
    if (severityMatch) {
      metadata.severity = severityMatch[1].trim().toLowerCase();
    }

    // Extract MITRE ATT&CK techniques
    const mitreMatch = content.match(/\*\*MITRE ATT&CK\*\*:\s*(.+)/i);
    if (mitreMatch) {
      metadata.techniques = mitreMatch[1]
        .split(',')
        .map(t => t.trim())
        .filter(t => t);
    }

    // Extract score
    const scoreMatch = content.match(INFO_CARD_SCORE);
    if (scoreMatch) {
      metadata.score = parseFloat(scoreMatch[1]);
    }

    // Extract score breakdown from table
    metadata.scoreBreakdown = parseLegacyScoreBreakdown(content);

    return metadata;
  }

  /**
   * Extract validator descriptions from _info.md "Bundled Validators" section.
   * Parses "### N. Validator Name" headings and takes the first line after as description.
   */
  static extractValidatorDescriptions(filePath: string, roots: string[] = [path.dirname(filePath)]): Record<string, string> {
    const content = this.readFile(filePath, roots);
    const descriptions: Record<string, string> = {};

    // Find the "Bundled Validators" section
    const sectionMatch = content.match(/##\s*Bundled Validators\s*\n([\s\S]*?)(?=\n##[^#]|$)/i);
    if (!sectionMatch) return descriptions;

    const section = sectionMatch[1];

    // Match each "### N. Validator Name" heading followed by content
    const validatorPattern = /###\s*\d+\.\s*(.+)\n([\s\S]*?)(?=\n###\s*\d+\.|$)/g;
    let match;
    while ((match = validatorPattern.exec(section)) !== null) {
      // Headings may carry a count ("Credential & Password Policy (10 controls)");
      // results name the validator without it, so key by the bare name.
      const name = match[1].trim().replace(/\s*\(\d+\s+controls?\)$/i, '');
      const body = match[2].trim();
      // First non-empty line is the description
      const firstLine = body.split('\n').find(l => l.trim().length > 0);
      if (firstLine) {
        descriptions[name] = firstLine.trim();
      }
    }

    return descriptions;
  }

  /**
   * Detect multi-stage architecture and extract stage information
   */
  static extractStageInfo(testDir: string, uuid?: string, roots: string[] = [testDir]): StageInfo[] {
    const stages: StageInfo[] = [];
    const files = fs.readdirSync(testDir);
    const declared = uuid
      ? this.extractStageHeadings(path.join(testDir, `${uuid}_info.md`), roots)
      : new Map<number, StageHeading>();

    // Look for stage-T*.go files
    const stageFiles = files.filter(f => f.match(/^stage-T[\d.]+\.go$/i));

    stageFiles.forEach((fileName, index) => {
      const techniqueMatch = fileName.match(/stage-(T[\d.]+)\.go/i);
      if (techniqueMatch) {
        const technique = techniqueMatch[1];
        const filePath = path.join(testDir, fileName);

        try {
          const content = this.readFile(filePath, roots);

          // Extract stage ID
          const stageIdMatch = content.match(/STAGE_ID\s*=\s*(\d+)/);
          const stageId = stageIdMatch ? parseInt(stageIdMatch[1]) : index + 1;

          // A heading that doesn't name the stage's own technique belongs to
          // another stage (numbering mismatch), so it is ignored.
          const heading = declared.get(stageId);
          const ownHeading = heading?.techniques.includes(technique) ? heading : undefined;
          const techniques = ownHeading
            ? [technique, ...ownHeading.techniques.filter((t) => t !== technique)]
            : [technique];

          // Name: the file's "STAGE N: name" header (optionally "STAGE N (v2):"),
          // else the info card heading's title, else a "// Stage N — …" comment,
          // else the stage number. Never the file's position in the directory.
          const headerMatch = content.match(/STAGE \d+\s*(?:\([^)\n]*\))?:\s*(.+)/i);
          const commentMatch = content.match(/^\s*\/\/\s*Stage\s+\d+\s*[—–-]\s*(.+)$/im);
          const stageName = headerMatch?.[1].trim()
            || ownHeading?.title
            || (commentMatch ? stageTitle(commentMatch[1]) : undefined)
            || `Stage ${stageId}`;

          stages.push({
            stageId,
            technique,
            techniques,
            name: stageName,
            fileName,
          });
        } catch (error) {
          console.error(`Error reading stage file ${fileName}:`, error);
        }
      }
    });

    // Sort by stage ID
    return stages.sort((a, b) => a.stageId - b.stageId);
  }

  /**
   * ATT&CK techniques and title of each `Stage N` heading of an info card,
   * keyed by stage number: "### Stage 1 — Execution (T1059.001, T1562.001, T1112)"
   * or "### Stage 2 — T1572 Protocol Tunneling + T1021.004 SSH". Only the
   * heading line counts; body text often mentions techniques the stage doesn't
   * perform.
   */
  static extractStageHeadings(
    infoCardPath: string,
    roots: string[] = [path.dirname(infoCardPath)],
  ): Map<number, StageHeading> {
    const byStage = new Map<number, StageHeading>();
    let content: string;
    try {
      if (!fs.existsSync(infoCardPath)) return byStage;
      content = this.readFile(infoCardPath, roots);
    } catch {
      return byStage;
    }
    for (const line of content.split(/\r?\n/)) {
      const heading = line.match(/^#{2,4}\s+Stage\s+(\d+)\b(.*)$/i);
      if (!heading) continue;
      const stageId = parseInt(heading[1], 10);
      const ids = [...new Set(heading[2].match(TECHNIQUE_ID) ?? [])];
      if (ids.length > 0 && !byStage.has(stageId)) {
        byStage.set(stageId, { techniques: ids, title: stageTitle(heading[2]) });
      }
    }
    return byStage;
  }

  /**
   * Combine metadata from multiple sources
   * @param testDir - Full path to the test directory
   * @param uuid - The test UUID
   * @param category - The category folder name (optional, for categorical structure)
   */
  static extractTestMetadata(
    testDir: string,
    uuid: string,
    category?: string,
    roots: string[] = [testDir],
  ): TestMetadata {
    const metadata: Partial<TestMetadata> = {
      uuid,
      category, // Set from folder structure
      techniques: [],
      tactics: [],
      tags: [],
      integrations: [],
      isacaControlIds: [],
      cisaDomains: [],
      cobitObjectives: [],
      stages: [],
      isMultiStage: false,
    };

    // Store category from folder structure (should not be overwritten)
    const folderCategory = category;

    // Extract from main Go file
    const mainGoFile = path.join(testDir, `${uuid}.go`);
    if (fs.existsSync(mainGoFile)) {
      const goData = this.extractFromGoFile(mainGoFile, roots);
      // Merge arrays
      this.mergeArrayField(metadata, goData, 'techniques');
      this.mergeArrayField(metadata, goData, 'tactics');
      this.mergeArrayField(metadata, goData, 'tags');
      this.mergeArrayField(metadata, goData, 'isacaControlIds');
      this.mergeArrayField(metadata, goData, 'cisaDomains');
      this.mergeArrayField(metadata, goData, 'cobitObjectives');
      // Assign other fields (but not arrays, we already merged them)
      const { techniques, tactics, tags, isacaControlIds, cisaDomains, cobitObjectives, ...otherGoData } = goData;
      Object.assign(metadata, otherGoData);
    }

    // Extract from README
    const readmePath = path.join(testDir, 'README.md');
    if (fs.existsSync(readmePath)) {
      const readmeData = this.extractFromReadme(readmePath, roots);
      // Merge techniques arrays
      this.mergeArrayField(metadata, readmeData, 'techniques');
      // Assign other fields
      const { techniques, ...otherReadmeData } = readmeData;
      Object.assign(metadata, otherReadmeData);
    }

    // Extract from info card
    const infoCardPath = path.join(testDir, `${uuid}_info.md`);
    if (fs.existsSync(infoCardPath)) {
      const infoData = this.extractFromInfoCard(infoCardPath, roots);
      // Merge techniques arrays
      this.mergeArrayField(metadata, infoData, 'techniques');
      // Assign other fields
      const { techniques, ...otherInfoData } = infoData;
      Object.assign(metadata, otherInfoData);
    }

    // Extract validator descriptions from _info.md (for bundle tests)
    if (fs.existsSync(infoCardPath)) {
      const validatorDescs = this.extractValidatorDescriptions(infoCardPath, roots);
      if (Object.keys(validatorDescs).length > 0) {
        metadata.validatorDescriptions = validatorDescs;
      }
    }

    // Extract stage information
    metadata.stages = this.extractStageInfo(testDir, uuid, roots);
    metadata.isMultiStage = metadata.stages.length > 0;

    // Ensure folder category takes precedence over any extracted category
    if (folderCategory) {
      metadata.category = folderCategory;
    }

    return metadata as TestMetadata;
  }

  /**
   * Helper to merge array fields from source into target
   */
  private static mergeArrayField(
    target: Partial<TestMetadata>,
    source: Partial<TestMetadata>,
    field: 'techniques' | 'tactics' | 'tags' | 'isacaControlIds' | 'cisaDomains' | 'cobitObjectives'
  ): void {
    const sourceArray = source[field];
    if (sourceArray && sourceArray.length > 0) {
      const targetArray = target[field] || [];
      target[field] = Array.from(new Set([...targetArray, ...sourceArray]));
    }
  }
}
