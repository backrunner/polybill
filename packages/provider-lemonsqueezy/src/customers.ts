import {
  assertHostedHttpsUrl,
  invalid,
  object,
  optionalString,
  stringField,
  type CustomerProvider,
  type ProviderContext,
  type ProviderCustomerSnapshot,
} from "@polybill/adapter-kit";
import { lemonRequest } from "./client.js";
import { lemonResult } from "./result.js";

export const lemonCustomers: CustomerProvider = {
  async get(context, externalId) {
    const value = decode(
      context,
      (await lemonRequest(context, "GET", `/customers/${encodeURIComponent(externalId)}`)).json(),
    );
    if (value.externalId !== externalId)
      throw invalid("lemonSqueezy", "lemonSqueezy.customer.read");
    return lemonResult(context, value);
  },
  async update(context, externalId, input) {
    const value = decode(
      context,
      (
        await lemonRequest(context, "PATCH", `/customers/${encodeURIComponent(externalId)}`, {
          data: {
            type: "customers",
            id: externalId,
            attributes: {
              ...(input.name === undefined ? {} : { name: input.name }),
              ...(input.email === undefined ? {} : { email: input.email }),
              ...(input.metadata === undefined ? {} : { custom_data: input.metadata }),
            },
          },
        })
      ).json(),
    );
    if (value.externalId !== externalId)
      throw invalid("lemonSqueezy", "lemonSqueezy.customer.update");
    return lemonResult(context, value);
  },
  async portal(context, externalId) {
    const root = jsonApiData(
      (await lemonRequest(context, "GET", `/customers/${encodeURIComponent(externalId)}`)).json(),
      "lemonSqueezy.customer.portal.decode",
    );
    const id = stringField(root, "id", "lemonSqueezy", "lemonSqueezy.customer.portal.decode");
    if (id !== externalId) throw invalid("lemonSqueezy", "lemonSqueezy.customer.portal.decode");
    const attributes = object(
      root.attributes,
      "lemonSqueezy",
      "lemonSqueezy.customer.portal.decode",
    );
    if (attributes.test_mode !== (context.connection.environment === "test"))
      throw invalid("lemonSqueezy", "lemonSqueezy.customer.portal.decode");
    const urls = object(attributes.urls, "lemonSqueezy", "lemonSqueezy.customer.portal.decode");
    return lemonResult(context, {
      externalId,
      url: assertHostedHttpsUrl(
        stringField(urls, "customer_portal", "lemonSqueezy", "lemonSqueezy.customer.portal.decode"),
        "lemonSqueezy",
        "lemonSqueezy.customer.portal.decode",
      ),
    });
  },
};

function decode(context: ProviderContext, value: unknown): ProviderCustomerSnapshot {
  const root = jsonApiData(value, "lemonSqueezy.customer.decode");
  const attributes = object(root.attributes, "lemonSqueezy", "lemonSqueezy.customer.decode");
  if (attributes.test_mode !== (context.connection.environment === "test"))
    throw invalid("lemonSqueezy", "lemonSqueezy.customer.decode");
  const email = optionalString(attributes, "email");
  const name = optionalString(attributes, "name");
  return {
    externalId: stringField(root, "id", "lemonSqueezy", "lemonSqueezy.customer.decode"),
    ...(email === undefined ? {} : { email }),
    ...(name === undefined ? {} : { name }),
    status: "active",
  };
}

function jsonApiData(value: unknown, operation: string) {
  return object(object(value, "lemonSqueezy", operation).data, "lemonSqueezy", operation);
}
