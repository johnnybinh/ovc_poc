{{- define "ovc.name" -}}ovc-server{{- end }}

{{/* Common labels. Call with (dict "ctx" $ "component" "ovc-api"). */}}
{{- define "ovc.labels" -}}
{{ include "ovc.selector" . }}
app.kubernetes.io/part-of: {{ include "ovc.name" .ctx }}
app.kubernetes.io/managed-by: {{ .ctx.Release.Service }}
helm.sh/chart: {{ .ctx.Chart.Name }}-{{ .ctx.Chart.Version }}
{{- end }}

{{- define "ovc.selector" -}}
app.kubernetes.io/name: {{ .component }}
app.kubernetes.io/instance: {{ .ctx.Release.Name }}
{{- end }}

{{/* Image reference from an image block {registry, repository, tag}. */}}
{{- define "ovc.image" -}}
{{- with .registry }}{{ . }}/{{ end }}{{ .repository }}:{{ .tag }}
{{- end }}

{{- define "ovc.mongoHostPath" -}}
{{- default (printf "/mnt/ovc-server-%s-mongo" .Values.env) .Values.mongodb.persistence.hostPath }}
{{- end }}

{{- define "ovc.backupHostPath" -}}
{{- default (printf "/mnt/ovc-server-%s-backup" .Values.env) .Values.backup.hostPath }}
{{- end }}

{{/* PVs are cluster-scoped, so include the namespace to keep dev and prod apart. */}}
{{- define "ovc.mongoPvName" -}}{{ .Release.Namespace }}-mongodb-data{{- end }}

{{/* Reuse a key from an existing Secret, else generate a random value.
     Call with (list $secretOrEmpty "KEY" length). Returns plain text. */}}
{{- define "ovc.secretValue" -}}
{{- $s := index . 0 -}}{{- $k := index . 1 -}}
{{- if and $s $s.data (hasKey $s.data $k) -}}
{{- index $s.data $k | b64dec -}}
{{- else -}}
{{- randAlphaNum (index . 2) -}}
{{- end -}}
{{- end }}

{{- define "ovc.scheduling" -}}
{{- with .Values.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end }}
