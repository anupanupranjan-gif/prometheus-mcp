// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import { config } from "../config.js";

// The allowlist of services the tools may look at. Every name, selector,
// URL, metric job and log stream below was checked against the live cluster
// (NR-221 discovery, 2026-12-26). Tools reject any service not listed here.

export type LogFormat = "spring" | "other";

export interface ServiceDef {
  name: string;
  description: string;
  namespace?: string;          // absent for services outside the cluster
  podSelector?: string;        // Kubernetes label selector
  healthUrl?: string;          // HTTP endpoint that answers 200 when healthy
  metricsJob?: string;         // Prometheus `job` label, when scraped
  lokiJob?: string;            // Loki `job` label (namespace/app)
  logFormat: LogFormat;
}

export const SERVICES: readonly ServiceDef[] = [
  {
    name: "search-api",
    description: "SearchX search API (Spring Boot): hybrid search, Ask AI, chat",
    namespace: "default", podSelector: "app=search-api",
    healthUrl: "http://search-api.default.svc.cluster.local/actuator/health",
    metricsJob: "search-api", lokiJob: "default/search-api", logFormat: "spring",
  },
  {
    name: "nexarank-api",
    description: "NexaRank API (Spring Boot): query enrichment pipeline, rules, facets",
    namespace: "default", podSelector: "app=nexarank-api",
    healthUrl: "http://nexarank-api.default.svc.cluster.local/actuator/health",
    metricsJob: "nexarank-api", lokiJob: "default/nexarank-api", logFormat: "spring",
  },
  {
    name: "nexarank-click-consumer",
    description: "Kafka consumer relaying search clicks to NexaRank",
    namespace: "default", podSelector: "app=nexarank-click-consumer",
    lokiJob: "default/nexarank-click-consumer", logFormat: "spring",
  },
  {
    name: "search-ui",
    description: "SearchX storefront (static React app behind nginx)",
    namespace: "default", podSelector: "app=search-ui",
    healthUrl: "http://search-ui.default.svc.cluster.local/",
    lokiJob: "default/search-ui", logFormat: "other",
  },
  {
    name: "nexarank-ui",
    description: "NexaRank merchandising console (static React app)",
    namespace: "default", podSelector: "app=nexarank-ui",
    healthUrl: "http://nexarank-ui.default.svc.cluster.local/nexarank-ui/",
    lokiJob: "default/nexarank-ui", logFormat: "other",
  },
  {
    name: "kong",
    description: "Kong API gateway in front of search-api (/api/v1)",
    namespace: "kong", podSelector: "app.kubernetes.io/name=kong",
    healthUrl: "http://kong-kong-status.kong.svc.cluster.local:8100/status/ready",
    metricsJob: "kong-kong-status", lokiJob: "kong/kong", logFormat: "other",
  },
  {
    name: "redis",
    description: "Redis: search-api result/RAG cache, NexaRank rule-cache version",
    namespace: "default", podSelector: "app.kubernetes.io/name=redis",
    metricsJob: "redis-metrics", lokiJob: "default/redis", logFormat: "other",
  },
  {
    name: "postgres",
    description: "PostgreSQL: NexaRank rules, config, analytics",
    namespace: "default", podSelector: "app.kubernetes.io/name=postgresql",
    lokiJob: "default/postgresql", logFormat: "other",
  },
  {
    name: "elasticsearch",
    description: "Elasticsearch: SearchX product index (no metrics are scraped)",
    namespace: "elasticsearch",
    podSelector: "elasticsearch.k8s.elastic.co/cluster-name=searchx,common.k8s.elastic.co/type=elasticsearch",
    lokiJob: "elasticsearch/searchx-es-default", logFormat: "other",
  },
  {
    name: "kafka",
    description: "Kafka: search-clicks topic (no metrics are scraped)",
    namespace: "kafka", podSelector: "strimzi.io/cluster=searchx-kafka,strimzi.io/kind=Kafka",
    lokiJob: "kafka/kafka", logFormat: "other",
  },
  {
    name: "ollama",
    description: "Ollama LLM server on the VM host (outside the cluster)",
    healthUrl: `${config.ollamaUrl}/api/version`, logFormat: "other",
  },
  {
    name: "prometheus",
    description: "Prometheus metrics store",
    namespace: "monitoring", podSelector: "app.kubernetes.io/name=prometheus",
    healthUrl: `${config.prometheusUrl}/-/ready`, logFormat: "other",
  },
  {
    name: "loki",
    description: "Loki log store",
    namespace: "monitoring", podSelector: "app=loki",
    healthUrl: `${config.lokiUrl}/ready`, logFormat: "other",
  },
  {
    name: "grafana",
    description: "Grafana dashboards",
    namespace: "monitoring", podSelector: "app.kubernetes.io/name=grafana",
    healthUrl: `${config.grafanaUrl}/api/health`, logFormat: "other",
  },
];

export const SERVICE_NAMES = SERVICES.map((s) => s.name) as [string, ...string[]];

export function findService(name: string): ServiceDef | undefined {
  return SERVICES.find((s) => s.name === name);
}

/** Namespaces the service account needs pod read access in. */
export const NAMESPACES = [...new Set(SERVICES.map((s) => s.namespace).filter((n): n is string => !!n))];
