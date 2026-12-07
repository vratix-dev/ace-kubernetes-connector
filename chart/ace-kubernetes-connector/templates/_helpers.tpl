{{/* Object names match the manifest Ace generates, so either installer can replace the other. */}}
{{- define "connector.name" -}}
{{- printf "ace-%s-%s" .Values.mode (substr 0 8 .Values.connectorId) -}}
{{- end -}}

{{- define "connector.secretName" -}}
{{- default (include "connector.name" .) .Values.existingSecret -}}
{{- end -}}

{{- define "connector.subject" -}}
- kind: ServiceAccount
  name: {{ include "connector.name" . }}
  namespace: {{ .Release.Namespace }}
{{- end -}}

{{/* Effective scope: both connectors cover every namespace unless told otherwise; only the reader reads cluster-scoped objects by default. */}}
{{- define "connector.allNamespaces" -}}
{{- ne (toString .Values.allNamespaces) "false" -}}
{{- end -}}

{{- define "connector.clusterResources" -}}
{{- if kindIs "invalid" .Values.clusterResources -}}{{- eq .Values.mode "read" -}}{{- else -}}{{- eq (toString .Values.clusterResources) "true" -}}{{- end -}}
{{- end -}}

{{- define "connector.validate" -}}
{{- if and (ne (include "connector.allNamespaces" .) "true") (not .Values.namespaces) -}}
{{- fail "Select at least one namespace, or leave allNamespaces unset to cover every namespace." -}}
{{- end -}}
{{- if and .Values.token .Values.existingSecret -}}
{{- fail "Set either existingSecret or token, not both." -}}
{{- end -}}
{{- if not (or .Values.token .Values.existingSecret) -}}
{{- fail "Set existingSecret to a Secret holding the Ace connector credential under the key \"token\", or pass it with --set-file token=PATH." -}}
{{- end -}}
{{- if and .Values.token (lt (len (trim .Values.token)) 32) -}}
{{- fail "The Ace connector credential is too short." -}}
{{- end -}}
{{- end -}}

{{/* Namespaced read access: every supported namespaced resource except Secrets, plus pod logs. Rules for an absent CRD grant nothing. */}}
{{- define "connector.readRules" -}}
- apiGroups: [""]
  resources: [pods, services, endpoints, configmaps, events, persistentvolumeclaims, resourcequotas, limitranges, serviceaccounts, pods/log]
  verbs: [get, list]
{{- if .Values.diagnostics }}
# Diagnostics: the reader runs its fixed read-only checks (Redis PING and INFO, Kafka group and topic describe,
# pg_isready, a DNS lookup, a Prometheus query) inside containers.
- apiGroups: [""]
  resources: [pods/exec]
  verbs: [create, get]
{{- end }}
- apiGroups: [apps]
  resources: [deployments, replicasets, statefulsets, daemonsets, controllerrevisions]
  verbs: [get, list]
- apiGroups: [batch]
  resources: [jobs, cronjobs]
  verbs: [get, list]
- apiGroups: [networking.k8s.io]
  resources: [ingresses, networkpolicies]
  verbs: [get, list]
- apiGroups: [discovery.k8s.io]
  resources: [endpointslices]
  verbs: [get, list]
- apiGroups: [autoscaling]
  resources: [horizontalpodautoscalers]
  verbs: [get, list]
- apiGroups: [policy]
  resources: [poddisruptionbudgets]
  verbs: [get, list]
- apiGroups: [rbac.authorization.k8s.io]
  resources: [roles, rolebindings]
  verbs: [get, list]
- apiGroups: [argoproj.io]
  resources: [applications, rollouts]
  verbs: [get, list]
- apiGroups: [kustomize.toolkit.fluxcd.io]
  resources: [kustomizations]
  verbs: [get, list]
- apiGroups: [helm.toolkit.fluxcd.io]
  resources: [helmreleases]
  verbs: [get, list]
{{- end -}}

{{- define "connector.clusterReadRules" -}}
- apiGroups: [""]
  resources: [nodes]
  verbs: [get, list]
- apiGroups: [""]
  resources: [namespaces]
  verbs: [get, list]
- apiGroups: [""]
  resources: [persistentvolumes]
  verbs: [get, list]
- apiGroups: [storage.k8s.io]
  resources: [storageclasses]
  verbs: [get, list]
- apiGroups: [rbac.authorization.k8s.io]
  resources: [clusterroles]
  verbs: [get, list]
- apiGroups: [rbac.authorization.k8s.io]
  resources: [clusterrolebindings]
  verbs: [get, list]
- apiGroups: [admissionregistration.k8s.io]
  resources: [mutatingwebhookconfigurations]
  verbs: [get, list]
- apiGroups: [admissionregistration.k8s.io]
  resources: [validatingwebhookconfigurations]
  verbs: [get, list]
{{- end -}}


{{/* The writer's namespaced changes, in every namespace: the supported kinds and the subresources Ace uses, never Secrets or cluster-scoped objects. */}}
{{- define "connector.writeRules" -}}
- apiGroups: [""]
  resources: [pods, services, endpoints, configmaps, events, persistentvolumeclaims, resourcequotas, limitranges, serviceaccounts, pods/log, pods/exec, pods/eviction]
  verbs: [get, list, patch, create, delete]
- apiGroups: [apps]
  resources: [deployments, replicasets, statefulsets, daemonsets, controllerrevisions]
  verbs: [get, list, patch, create, delete]
- apiGroups: [batch]
  resources: [jobs, cronjobs]
  verbs: [get, list, patch, create, delete]
- apiGroups: [networking.k8s.io]
  resources: [ingresses, networkpolicies]
  verbs: [get, list, patch, create, delete]
- apiGroups: [discovery.k8s.io]
  resources: [endpointslices]
  verbs: [get, list, patch, create, delete]
- apiGroups: [autoscaling]
  resources: [horizontalpodautoscalers]
  verbs: [get, list, patch, create, delete]
- apiGroups: [policy]
  resources: [poddisruptionbudgets]
  verbs: [get, list, patch, create, delete]
- apiGroups: [rbac.authorization.k8s.io]
  resources: [roles, rolebindings]
  verbs: [get, list, patch, create, delete]
- apiGroups: [argoproj.io]
  resources: [applications, rollouts, rollouts/status]
  verbs: [get, list, patch, create, delete]
- apiGroups: [kustomize.toolkit.fluxcd.io]
  resources: [kustomizations]
  verbs: [get, list, patch, create, delete]
- apiGroups: [helm.toolkit.fluxcd.io]
  resources: [helmreleases]
  verbs: [get, list, patch, create, delete]
{{- end -}}