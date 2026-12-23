/** Painless: the receipt's own time (resolved_at, else dry_run_at) as epoch millis; guarded for fields an older index never mapped. */
export const RECEIPT_TIME_SORT = {
  _script: {
    type: 'number',
    order: 'desc',
    script: {
      lang: 'painless',
      source: "def r = 'f0rtika.auto_resolved_at'; def d = 'f0rtika.auto_resolve_dry_run_at'; if (doc.containsKey(r) && doc[r].size() > 0) { return doc[r].value.toInstant().toEpochMilli(); } if (doc.containsKey(d) && doc[d].size() > 0) { return doc[d].value.toInstant().toEpochMilli(); } return 0L;",
    },
  },
} as const;
