import { z } from "zod";

/**
 * Minimum-projection Tolerant Reader article schema.
 * Validates only fields mapped into NewsCard (plus datatype) and relies on
 * Zod's default `.strip()` behavior to ignore unreferenced upstream fields.
 */
export const ArticleSchema = z.object({
  // Core required fields (invalid -> quarantine/drop article)
  article_id: z.string().min(1),
  link: z.string().url(),
  title: z.string().min(1),
  datatype: z.literal("news"),
  pubDate: z.string().min(1),
  source_id: z.string().min(1),

  // Degradable enrichment fields (malformed/null/missing -> safe fallback)
  description: z
    .string()
    .nullable()
    .optional()
    .transform((v) => v ?? null)
    .catch(null),
  image_url: z
    .string()
    .url()
    .nullable()
    .optional()
    .transform((v) => v ?? null)
    .catch(null),
  category: z
    .array(z.string())
    .nullable()
    .optional()
    .transform((v) => v ?? [])
    .catch([]),
});

/**
 * Outer NewsData.io response envelope schema.
 * Articles are parsed individually to enable per-article quarantine.
 */
export const NewsApiResponseSchema = z.object({
  status: z.enum(["success", "error"]),
  totalResults: z.number().optional(),
  results: z.array(z.unknown()),
  nextPage: z.string().nullable().optional(),
});

export type Article = z.infer<typeof ArticleSchema>;
export type NewsApiResponse = z.infer<typeof NewsApiResponseSchema>;

