import {
  AIConversationInterface,
  AIConversationWithoutMessages,
  aiConversationValidator,
} from "shared/validators";
import { UpdateProps } from "shared/types/base-model";
import type { AIChatMessage } from "shared/ai-chat";
import { getCollection } from "back-end/src/util/mongo.util";
import { scrubExpiredConversationMessages } from "back-end/src/util/productAnalyticsRetention";
import { MakeModelClass } from "./BaseModel";

const COLLECTION_NAME = "aiconversations";

// Conversations that may hold tool results past the cutoff not yet scrubbed:
// never swept, or written to since the last sweep. Sweeping sets the marker to
// the cutoff, so a run never picks the same conversation twice.
function expiredFilter(cutoff: Date) {
  return {
    dateCreated: { $lt: cutoff },
    $or: [
      { toolResultsExpiredThrough: { $exists: false } },
      {
        toolResultsExpiredThrough: { $lt: cutoff },
        $expr: { $lt: ["$toolResultsExpiredThrough", "$dateUpdated"] },
      },
    ],
  };
}

const BaseClass = MakeModelClass({
  schema: aiConversationValidator,
  collectionName: COLLECTION_NAME,
  idPrefix: "conv_",
  globallyUniquePrimaryKeys: true,
  additionalIndexes: [
    {
      fields: { userId: 1, organization: 1, agentType: 1, dateCreated: -1 },
    },
    // The retention job's range scan
    { fields: { dateCreated: 1 } },
  ],
  defaultValues: {
    agentType: "product-analytics",
  },
});

export class AIConversationModel extends BaseClass {
  public static async dangerousCountExpiredFromAllOrgs(
    cutoff: Date,
  ): Promise<number> {
    return getCollection(COLLECTION_NAME).countDocuments(expiredFilter(cutoff));
  }

  // For the retention job, which has no request context. Raw writes on
  // purpose: no dateUpdated change. Each write is guarded on the dateUpdated
  // it read, so a chat turn saved meanwhile is never overwritten; that
  // conversation is swept again on a later run.
  public static async dangerousScrubExpiredToolResultsFromAllOrgs(
    cutoff: Date,
    limit: number,
  ): Promise<{ seen: number; scrubbed: number; results: number }> {
    const collection = getCollection(COLLECTION_NAME);
    const docs = await collection
      .find(expiredFilter(cutoff), {
        projection: { _id: 1, messages: 1, dateUpdated: 1 },
        sort: { dateCreated: 1 },
        limit,
      })
      .toArray();
    let scrubbed = 0;
    let results = 0;
    for (const doc of docs) {
      const changed = scrubExpiredConversationMessages(
        doc.messages as AIChatMessage[] | undefined,
        cutoff,
      );
      const count = Object.keys(changed).length;
      const res = await collection.updateOne(
        { _id: doc._id, dateUpdated: doc.dateUpdated ?? null },
        { $set: { ...changed, toolResultsExpiredThrough: cutoff } },
      );
      if (res.modifiedCount && count) {
        scrubbed++;
        results += count;
      }
    }
    return { seen: docs.length, scrubbed, results };
  }

  // Past retention reads as removed on every path, even before the job runs
  protected migrate(legacyDoc: unknown): AIConversationInterface {
    const doc = legacyDoc as AIConversationInterface;
    scrubExpiredConversationMessages(doc.messages as AIChatMessage[]);
    return doc;
  }

  protected canRead(doc: AIConversationInterface): boolean {
    return doc.userId === this.context.userId;
  }

  protected canCreate(doc: AIConversationInterface): boolean {
    return doc.userId === this.context.userId;
  }

  protected canUpdate(
    existing: AIConversationInterface,
    _updates: UpdateProps<AIConversationInterface>,
  ): boolean {
    return existing.userId === this.context.userId;
  }

  protected canDelete(existing: AIConversationInterface): boolean {
    return existing.userId === this.context.userId;
  }

  // Avoid loading the embedded messages for this periodic update.
  public async touchStreamedAt(
    id: string,
  ): Promise<{ isStreaming: boolean } | null> {
    const now = new Date();
    const { value } = await this._dangerousGetCollection().findOneAndUpdate(
      { organization: this.context.org.id, id, userId: this.context.userId },
      { $set: { lastStreamedAt: now, dateUpdated: now } },
      { returnDocument: "after", projection: { isStreaming: 1 } },
    );
    if (!value) return null;

    return { isStreaming: !!value.isStreaming };
  }

  /**
   * Returns all non-empty conversations for the current user, sorted
   * newest-first, without loading the messages array.
   * When `agentType` is provided, only conversations for that agent are returned.
   */
  public async listByUser(
    agentType?: string,
  ): Promise<AIConversationWithoutMessages[]> {
    const query: Record<string, unknown> = { userId: this.context.userId };
    if (agentType) {
      query.agentType = agentType;
    }
    const docs = await this._find(query, {
      sort: { dateCreated: -1 },
      projection: { messages: 0 },
    });
    return docs as unknown as AIConversationWithoutMessages[];
  }
}
