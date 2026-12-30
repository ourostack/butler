#!/bin/bash
# The model's own chat template, with one change: a tool that find_tools loaded isn't listed at the top, because its description already
# stands where it was loaded. Usage: template.sh <props.json> <out.jinja>
jq -r .chat_template "$1" > "$2.was"
sed -E 's/\{%-? *for tool in tools *(-?)%\}/{%- for tool in tools if "[[below]]" not in (tool.function.description|default("")) \1%}/' "$2.was" > "$2"
diff "$2.was" "$2"; [ $? = 1 ]
