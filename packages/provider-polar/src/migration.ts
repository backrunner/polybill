import {
  arrayField,
  invalid,
  invalidProviderImportCursor,
  object,
  unsupportedProviderImport,
  type ProviderImportEntityType,
  type ProviderMigrationSource,
} from "@polybill/adapter-kit";
import { polarRequest, type PolarRequest } from "./client.js";

const supported = ["product", "price", "customer", "subscription", "payment"] as const;

export function createPolarMigration(
  request: PolarRequest = polarRequest,
): ProviderMigrationSource {
  return {
    supportedEntityTypes: supported,
    async scan(context, entityType, cursor) {
      if (!supported.includes(entityType as (typeof supported)[number]))
        throw unsupportedProviderImport(context, entityType);
      const requestedPage = pageNumber(context, cursor);
      const query = new URLSearchParams({ page: String(requestedPage), limit: "100" });
      const root = object(
        (await request(context, "GET", `${path(entityType)}?${query}`)).json(),
        "polar",
        "polar.migration.scan",
      );
      const items = arrayField(root, "items", "polar", "polar.migration.scan").map((item) =>
        object(item, "polar", "polar.migration.scan"),
      );
      const pagination = object(root.pagination, "polar", "polar.migration.scan");
      const totalCount = pagination.total_count;
      const maxPage = pagination.max_page;
      if (
        !Number.isSafeInteger(totalCount) ||
        Number(totalCount) < 0 ||
        !Number.isSafeInteger(maxPage) ||
        Number(maxPage) < 0
      )
        throw invalid("polar", "polar.migration.scan");
      if (Number(maxPage) === 0) {
        if (requestedPage === 1 && items.length === 0 && Number(totalCount) === 0)
          return { items: [] };
        throw invalid("polar", "polar.migration.scan");
      }
      if (Number(maxPage) < requestedPage) throw invalid("polar", "polar.migration.scan");
      return {
        items,
        ...(Number(maxPage) === requestedPage ? {} : { nextCursor: String(requestedPage + 1) }),
      };
    },
  };
}

function path(entityType: ProviderImportEntityType): string {
  const paths: Partial<Record<ProviderImportEntityType, string>> = {
    product: "/v1/products/",
    price: "/v1/products/",
    customer: "/v1/customers/",
    subscription: "/v1/subscriptions/",
    payment: "/v1/orders/",
  };
  const value = paths[entityType];
  if (value === undefined) throw new TypeError("Unsupported Polar migration entity");
  return value;
}

function pageNumber(
  context: Parameters<ProviderMigrationSource["scan"]>[0],
  cursor: string | undefined,
): number {
  if (cursor === undefined) return 1;
  if (!/^[1-9][0-9]{0,8}$/.test(cursor)) throw invalidProviderImportCursor(context);
  return Number(cursor);
}
