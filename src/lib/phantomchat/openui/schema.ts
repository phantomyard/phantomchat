/**
 * JSON Schema of "phantom cards v1", the ONLY components a card may use. It
 * was generated once with @openuidev/lang-core's createLibrary(...).toJSONSchema()
 * and is kept static so the app needs no zod schema at runtime. The component
 * list and argument order MUST match phantombot's PHANTOMCHAT_CARDS_INSTRUCTION
 * and PhantomOps' gateway prompt (see phantombot docs/how-to/phantomchat-cards.md).
 * src/tests/phantomchat/openui-cards.test.ts pins the component names.
 */
/* eslint-disable */
export const PHANTOM_CARDS_V1_SCHEMA = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "Card": {
      "$ref": "#/$defs/Card"
    },
    "Stack": {
      "$ref": "#/$defs/Stack"
    },
    "Text": {
      "$ref": "#/$defs/Text"
    },
    "Stat": {
      "$ref": "#/$defs/Stat"
    },
    "Badge": {
      "$ref": "#/$defs/Badge"
    },
    "Table": {
      "$ref": "#/$defs/Table"
    },
    "Progress": {
      "$ref": "#/$defs/Progress"
    },
    "BarChart": {
      "$ref": "#/$defs/BarChart"
    },
    "LineChart": {
      "$ref": "#/$defs/LineChart"
    },
    "PieChart": {
      "$ref": "#/$defs/PieChart"
    },
    "Link": {
      "$ref": "#/$defs/Link"
    },
    "Button": {
      "$ref": "#/$defs/Button"
    },
    "Form": {
      "$ref": "#/$defs/Form"
    },
    "Input": {
      "$ref": "#/$defs/Input"
    },
    "Select": {
      "$ref": "#/$defs/Select"
    },
    "Checkbox": {
      "$ref": "#/$defs/Checkbox"
    },
    "DateInput": {
      "$ref": "#/$defs/DateInput"
    }
  },
  "required": [
    "Card",
    "Stack",
    "Text",
    "Stat",
    "Badge",
    "Table",
    "Progress",
    "BarChart",
    "LineChart",
    "PieChart",
    "Link",
    "Button",
    "Form",
    "Input",
    "Select",
    "Checkbox",
    "DateInput"
  ],
  "additionalProperties": false,
  "$defs": {
    "Card": {
      "type": "object",
      "properties": {
        "title": {
          "type": "string"
        },
        "children": {
          "type": "array",
          "items": {}
        },
        "subtitle": {
          "type": "string"
        }
      },
      "required": [
        "title",
        "children"
      ],
      "additionalProperties": false,
      "description": "A card with a title and children"
    },
    "Stack": {
      "type": "object",
      "properties": {
        "children": {
          "type": "array",
          "items": {}
        },
        "direction": {
          "type": "string",
          "enum": [
            "column",
            "row"
          ]
        }
      },
      "required": [
        "children"
      ],
      "additionalProperties": false,
      "description": "Lays children out in a column or a row"
    },
    "Text": {
      "type": "object",
      "properties": {
        "text": {
          "type": "string"
        },
        "tone": {
          "type": "string",
          "enum": [
            "default",
            "muted",
            "strong"
          ]
        }
      },
      "required": [
        "text"
      ],
      "additionalProperties": false,
      "description": "A paragraph"
    },
    "Stat": {
      "type": "object",
      "properties": {
        "label": {
          "type": "string"
        },
        "value": {
          "type": [
            "string",
            "number"
          ]
        },
        "delta": {
          "type": "string"
        },
        "tone": {
          "type": "string",
          "enum": [
            "good",
            "bad",
            "neutral"
          ]
        }
      },
      "required": [
        "label",
        "value"
      ],
      "additionalProperties": false,
      "description": "A big number with a label"
    },
    "Badge": {
      "type": "object",
      "properties": {
        "text": {
          "type": "string"
        },
        "tone": {
          "type": "string",
          "enum": [
            "good",
            "warn",
            "bad",
            "info",
            "neutral"
          ]
        }
      },
      "required": [
        "text"
      ],
      "additionalProperties": false,
      "description": "A small status pill"
    },
    "Table": {
      "type": "object",
      "properties": {
        "columns": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "rows": {
          "type": "array",
          "items": {
            "type": "array",
            "items": {
              "type": [
                "string",
                "number"
              ]
            }
          }
        }
      },
      "required": [
        "columns",
        "rows"
      ],
      "additionalProperties": false,
      "description": "A table"
    },
    "Progress": {
      "type": "object",
      "properties": {
        "label": {
          "type": "string"
        },
        "value": {
          "type": "number"
        }
      },
      "required": [
        "label",
        "value"
      ],
      "additionalProperties": false,
      "description": "A progress bar 0-100"
    },
    "BarChart": {
      "type": "object",
      "properties": {
        "labels": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "values": {
          "type": "array",
          "items": {
            "type": "number"
          }
        },
        "title": {
          "type": "string"
        }
      },
      "required": [
        "labels",
        "values"
      ],
      "additionalProperties": false,
      "description": "Bar chart"
    },
    "LineChart": {
      "type": "object",
      "properties": {
        "labels": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "values": {
          "type": "array",
          "items": {
            "type": "number"
          }
        },
        "title": {
          "type": "string"
        }
      },
      "required": [
        "labels",
        "values"
      ],
      "additionalProperties": false,
      "description": "Line chart"
    },
    "PieChart": {
      "type": "object",
      "properties": {
        "labels": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "values": {
          "type": "array",
          "items": {
            "type": "number"
          }
        },
        "title": {
          "type": "string"
        }
      },
      "required": [
        "labels",
        "values"
      ],
      "additionalProperties": false,
      "description": "Pie chart"
    },
    "Link": {
      "type": "object",
      "properties": {
        "label": {
          "type": "string"
        },
        "url": {
          "type": "string"
        }
      },
      "required": [
        "label",
        "url"
      ],
      "additionalProperties": false,
      "description": "An https link"
    },
    "Button": {
      "type": "object",
      "properties": {
        "label": {
          "type": "string"
        },
        "action": {
          "type": "string"
        },
        "tone": {
          "type": "string",
          "enum": [
            "primary",
            "secondary",
            "danger"
          ]
        }
      },
      "required": [
        "label",
        "action"
      ],
      "additionalProperties": false,
      "description": "A button that sends an action back"
    },
    "Form": {
      "type": "object",
      "properties": {
        "id": {
          "type": "string"
        },
        "fields": {
          "type": "array",
          "items": {}
        },
        "submitLabel": {
          "type": "string"
        }
      },
      "required": [
        "id",
        "fields"
      ],
      "additionalProperties": false,
      "description": "A form that submits its fields back"
    },
    "Input": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string"
        },
        "label": {
          "type": "string"
        },
        "placeholder": {
          "type": "string"
        },
        "value": {
          "type": "string"
        }
      },
      "required": [
        "name",
        "label"
      ],
      "additionalProperties": false,
      "description": "A text field"
    },
    "Select": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string"
        },
        "label": {
          "type": "string"
        },
        "options": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "value": {
          "type": "string"
        }
      },
      "required": [
        "name",
        "label",
        "options"
      ],
      "additionalProperties": false,
      "description": "A dropdown"
    },
    "Checkbox": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string"
        },
        "label": {
          "type": "string"
        },
        "checked": {
          "type": "boolean"
        }
      },
      "required": [
        "name",
        "label"
      ],
      "additionalProperties": false,
      "description": "A checkbox"
    },
    "DateInput": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string"
        },
        "label": {
          "type": "string"
        },
        "value": {
          "type": "string"
        }
      },
      "required": [
        "name",
        "label"
      ],
      "additionalProperties": false,
      "description": "A date field"
    }
  }
} as const;

export const PHANTOM_CARDS_V1_COMPONENTS = Object.keys(PHANTOM_CARDS_V1_SCHEMA.properties);
