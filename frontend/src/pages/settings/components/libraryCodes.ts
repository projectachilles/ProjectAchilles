import type { LayoutFindingCode, TestWarningCode } from '@/types/test';

export const LIBRARY_PROBLEMS_URL = 'https://docs.projectachilles.io/docs/user-guide/test-browser/library-problems';

export function codeUrl(code: string): string {
  return `${LIBRARY_PROBLEMS_URL}#${code}`;
}

/** One line per code: the meaning column of library-problems.md, shortened. */
export const LAYOUT_CODE_TEXT: Record<LayoutFindingCode, string> = {
  uuid_outside_category: 'A test folder sits at the top of the repository, outside a category folder.',
  near_category_name: 'A folder looks like a category but is spelled differently.',
  near_uuid_name: 'A folder name looks like a UUID but is not a valid one, so it is not read as a test.',
  source_root_refused: 'The source root does not exist, is unreadable, or is not accepted as a test source. In a Git repository, tests must be under a top-level tests_source/ folder.',
};

export const WARNING_CODE_TEXT: Record<TestWarningCode, string> = {
  no_main_go: '<uuid>.go is missing from the test folder.',
  no_metadata_header: 'The main Go file has no metadata header comment with a NAME: line.',
  id_mismatch: "The ID: in the header differs from the folder's UUID.",
  no_overview: 'README.md has no ## Overview section.',
  no_score: 'No test score was found.',
  kit_marker_below_min: 'A kit file in the test carries a kit marker below the minimum.',
  embeds_left_out: 'The test embeds a file that the version fingerprint leaves out.',
};
