import type { PublicEventGalleryMedia } from "@/types/event";

const ceiling = 8_640_000_000_000_000;
export const galleryPageSize = 25;

export function galleryOrderKey(ms: number, id: string) {
  const time = Number.isFinite(ms) && ms > 0 && ms <= ceiling ? Math.trunc(ms) : 0;
  return String(ceiling - time).padStart(16, "0") + ":" + id;
}

export type OrderedPhoto = { key: string; photo: PublicEventGalleryMedia };

export function comparePhoto(a: OrderedPhoto, b: OrderedPhoto) {
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

export async function orderedCandidates(collection: FirebaseFirestore.CollectionReference, after: string,
  project: (doc: FirebaseFirestore.QueryDocumentSnapshot) => OrderedPhoto | null) {
  // Firestore omits missing fields from ordered queries. Include pre-migration
  // rows until every document has a key. Neither path writes during guest reads.
  const indexed = collection.where("galleryKey", ">=", "");
  const [all, keyed] = await Promise.all([collection.count().get(), indexed.count().get()]);
  if (all.data().count !== keyed.data().count) {
    const docs = await collection.where("visible", "==", true).get();
    return docs.docs.map(project).filter(row => row && row.key > after)
      .sort(comparePhoto).slice(0, galleryPageSize + 1);
  }
  const result: OrderedPhoto[] = [];
  let query = collection.orderBy("galleryKey");
  if (after) query = query.startAfter(after);
  while (result.length <= galleryPageSize) {
    const page = await query.limit(galleryPageSize + 1).get();
    for (const doc of page.docs) {
      const row = project(doc);
      if (row) result.push(row);
    }
    if (page.size <= galleryPageSize) break;
    query = collection.orderBy("galleryKey").startAfter(page.docs.at(-1));
  }
  return result.slice(0, galleryPageSize + 1);
}
