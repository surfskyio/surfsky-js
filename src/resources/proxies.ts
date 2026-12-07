import type { Surfsky } from "../client.js";
import type { Spec } from "../transport.js";
import { ref } from "../transport.js";
import type {
  ProxyCity,
  ProxyCountry,
  ProxyRegion,
  ProxyTraffic,
  ProxyType,
} from "../types.js";

const list = (data: unknown): any => data ?? [];

export function countriesSpec(type: Exclude<ProxyType, "mobile">): Spec<ProxyCountry[]> {
  return { method: "GET", path: "/proxies/countries", params: { type }, parse: list };
}

export function regionsSpec(country: string): Spec<ProxyRegion[]> {
  return {
    method: "GET",
    path: `/proxies/regions/${ref(country)}`,
    parse: list,
  };
}

export function citiesSpec(country: string, region: string): Spec<ProxyCity[]> {
  return {
    method: "GET",
    path: `/proxies/cities/${ref(country)}/${ref(region)}`,
    parse: list,
  };
}

export function trafficSpec(): Spec<ProxyTraffic> {
  return { method: "GET", path: "/proxies/traffic" };
}

export class Proxies {
  readonly client: Surfsky;

  constructor(client: Surfsky) {
    this.client = client;
  }

  async countries(
    type: Exclude<ProxyType, "mobile"> = "residential",
  ): Promise<ProxyCountry[]> {
    return this.client.call(countriesSpec(type));
  }

  async regions(country: string): Promise<ProxyRegion[]> {
    return this.client.call(regionsSpec(country));
  }

  async cities(country: string, region: string): Promise<ProxyCity[]> {
    return this.client.call(citiesSpec(country, region));
  }

  /** A kind the plan does not have is `null`. */
  async traffic(): Promise<ProxyTraffic> {
    return this.client.call(trafficSpec());
  }
}
