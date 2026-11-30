# Renders deploy/livekit/livekit.yaml with values from the environment.
#
# Substitution is a literal single pass: each placeholder is found with index()
# and the value is spliced in, so an API key containing & / \ | . * $ or any
# other regex or sed-special character is rendered verbatim. Values come from
# ENVIRON, never from argv, so they do not appear in the process table. Output
# stays valid YAML for any value: the template wraps each placeholder in a
# single-quoted scalar and an embedded apostrophe is doubled, as YAML requires.
#
# Usage: LIVEKIT_API_KEY=... APP_ORIGIN=... awk -f render.awk livekit.yaml

BEGIN {
  KEY_PLACEHOLDER = "${LIVEKIT_API_KEY}"
  ORIGIN_PLACEHOLDER = "${APP_ORIGIN}"

  api_key = ENVIRON["LIVEKIT_API_KEY"]
  app_origin = ENVIRON["APP_ORIGIN"]

  if (api_key == "") {
    print "render-livekit-config: LIVEKIT_API_KEY must be set" > "/dev/stderr"
    exit 1
  }
  if (app_origin == "") {
    print "render-livekit-config: APP_ORIGIN must be set" > "/dev/stderr"
    exit 1
  }
  # A newline would inject YAML lines, so refuse instead of quoting around it.
  if (api_key ~ /[\r\n]/ || app_origin ~ /[\r\n]/) {
    print "render-livekit-config: values must not contain newlines" > "/dev/stderr"
    exit 1
  }

  api_key = yaml_single_quoted(api_key)
  app_origin = yaml_single_quoted(app_origin)
}

function yaml_single_quoted(value,    escaped) {
  escaped = value
  gsub(/'/, "''", escaped)
  return escaped
}

# Replaces both placeholders in one left-to-right pass, so text inserted from a
# value is never scanned again.
function substitute_all(line,    out, key_at, origin_at, at, placeholder, value) {
  out = ""
  while (1) {
    key_at = index(line, KEY_PLACEHOLDER)
    origin_at = index(line, ORIGIN_PLACEHOLDER)
    if (key_at == 0 && origin_at == 0) {
      return out line
    }
    if (origin_at != 0 && (key_at == 0 || origin_at < key_at)) {
      at = origin_at
      placeholder = ORIGIN_PLACEHOLDER
      value = app_origin
    } else {
      at = key_at
      placeholder = KEY_PLACEHOLDER
      value = api_key
    }
    out = out substr(line, 1, at - 1) value
    line = substr(line, at + length(placeholder))
  }
}

{
  print substitute_all($0)
}
