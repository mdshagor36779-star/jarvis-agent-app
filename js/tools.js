/**
 * Core Agent Tool Engine for JARVIS.
 * Provides schema declarations for both Interactions API and Live WebSocket API,
 * plus deterministic client-side execution with live execution logging.
 */

import { Store, AGENT_MODES } from './store.js?v=2026-12-12-7';

const TOOL_SPECS = [
  {
    name: 'get_device_telemetry',
    description: 'Read live device status including battery percentage, charging state, network status, screen size, platform, and local time.',
    parameters: {
      type: 'object',
      properties: {},
    }
  },
  {
    name: 'manage_tasks',
    description: 'Create, list, toggle completion, or clear tasks in the user task queue.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'list', 'toggle', 'clear_completed'],
          description: 'Action to perform on the task queue.'
        },
        title: {
          type: 'string',
          description: 'Task title when action is add, or partial title to match when toggling.'
        },
        priority: {
          type: 'string',
          enum: ['low', 'normal', 'high'],
          description: 'Task priority when adding.'
        }
      },
      required: ['action']
    }
  },
  {
    name: 'memory_store',
    description: 'Save, recall, or delete persistent facts or user preferences in JARVIS long-term memory.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['save', 'recall', 'delete'],
          description: 'Memory operation.'
        },
        key: {
          type: 'string',
          description: 'Short topic key, e.g. user_name, favorite_language, wifi_note.'
        },
        value: {
          type: 'string',
          description: 'Value to remember when action is save.'
        }
      },
      required: ['action']
    }
  },
  {
    name: 'calculate',
    description: 'Evaluate a mathematical expression accurately (arithmetic, percentages, powers, sqrt, trig).',
    parameters: {
      type: 'object',
      properties: {
        expression: {
          type: 'string',
          description: 'Math expression to evaluate, e.g. "(1250 * 0.15) + 400" or "sqrt(144)".'
        }
      },
      required: ['expression']
    }
  },
  {
    name: 'set_timer',
    description: 'Set a countdown reminder or timer in seconds with a spoken and HUD alert when finished.',
    parameters: {
      type: 'object',
      properties: {
        seconds: {
          type: 'number',
          description: 'Duration in seconds (between 1 and 86400).'
        },
        label: {
          type: 'string',
          description: 'Short label for what the timer is for.'
        }
      },
      required: ['seconds', 'label']
    }
  },
  {
    name: 'get_current_time',
    description: 'Get the exact current date, day of week, and local time.',
    parameters: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'switch_agent_mode',
    description: 'Switch JARVIS agent persona mode between assistant, coder, researcher, or planner.',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['assistant', 'coder', 'researcher', 'planner'],
          description: 'Target agent mode.'
        }
      },
      required: ['mode']
    }
  }
];

export function getInteractionsTools(includeSearch = true) {
  const list = TOOL_SPECS.map(t => ({
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
  if (includeSearch) {
    list.push({ type: 'google_search' });
  }
  return list;
}

export function getLiveTools(includeSearch = true) {
  const list = [
    {
      functionDeclarations: TOOL_SPECS.map(t => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        behavior: 'NON_BLOCKING',
      }))
    }
  ];
  if (includeSearch) {
    list.push({ googleSearch: {} });
  }
  return list;
}

export function getGenerateContentTools(includeSearch = true) {
  const list = [
    {
      functionDeclarations: TOOL_SPECS.map(t => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }))
    }
  ];
  if (includeSearch) {
    list.push({ googleSearch: {} });
  }
  return list;
}

function safeEvalMath(expr) {
  const cleaned = String(expr || '')
    .replace(/×/g, '*')
    .replace(/÷/g, '/')
    .replace(/\^/g, '**')
    .trim();
  if (!cleaned || cleaned.length > 160) throw new Error('Invalid expression length');
  // Allow only digits, operators, parens, whitespace, dots, commas, and known Math identifiers
  const stripped = cleaned.replace(/\b(sqrt|abs|round|floor|ceil|min|max|pow|sin|cos|tan|log|PI|E)\b/g, '');
  if (/[^0-9+\-*/%().,\s]/.test(stripped)) {
    throw new Error('Unsupported characters in math expression');
  }
  const fn = new Function(
    'sqrt', 'abs', 'round', 'floor', 'ceil', 'min', 'max', 'pow', 'sin', 'cos', 'tan', 'log', 'PI', 'E',
    '"use strict"; return (' + cleaned + ');'
  );
  const res = fn(
    Math.sqrt, Math.abs, Math.round, Math.floor, Math.ceil,
    Math.min, Math.max, Math.pow, Math.sin, Math.cos, Math.tan, Math.log,
    Math.PI, Math.E
  );
  if (typeof res !== 'number' || !Number.isFinite(res)) {
    throw new Error('Result is not a finite number');
  }
  return Number(res.toPrecision(12));
}

const activeTimers = [];

export async function executeTool(name, args = {}, hooks = {}) {
  const t0 = performance.now();
  const exec = Store.pushExec({
    type: 'tool',
    title: name,
    detail: Object.keys(args).length ? JSON.stringify(args) : '{}',
    status: 'running',
  });
  if (hooks.onLog) hooks.onLog('[CMD] RUNNING ' + name, 'dim');

  let result;
  let ok = true;
  try {
    switch (name) {
      case 'get_device_telemetry': {
        let battery = 'unavailable';
        let charging = null;
        if (navigator.getBattery) {
          try {
            const b = await navigator.getBattery();
            battery = Math.round(b.level * 100) + '%';
            charging = b.charging;
          } catch { /* ignore */ }
        }
        result = {
          online: navigator.onLine,
          battery,
          charging,
          platform: navigator.platform || 'unknown',
          cores: navigator.hardwareConcurrency || null,
          memoryGB: navigator.deviceMemory || null,
          screen: window.innerWidth + 'x' + window.innerHeight,
          language: navigator.language,
          localTime: new Date().toLocaleString(),
          activeMode: Store.getSettings().agentMode,
        };
        break;
      }

      case 'manage_tasks': {
        const action = args.action || 'list';
        if (action === 'add') {
          const title = String(args.title || '').trim();
          if (!title) throw new Error('Task title required');
          const task = Store.addTask(title, args.priority || 'normal');
          result = { added: task, totalOpen: Store.getTasks().filter(t => !t.done).length };
        } else if (action === 'toggle') {
          const q = String(args.title || '').toLowerCase();
          const target = Store.getTasks().find(t => t.title.toLowerCase().includes(q));
          if (!target) throw new Error('No matching task found');
          const updated = Store.toggleTask(target.id);
          result = { toggled: updated };
        } else if (action === 'clear_completed') {
          Store.clearCompletedTasks();
          result = { remaining: Store.getTasks().length };
        } else {
          result = { tasks: Store.getTasks().slice(0, 20) };
        }
        break;
      }

      case 'memory_store': {
        const action = args.action || 'recall';
        if (action === 'save') {
          if (!args.key || !args.value) throw new Error('key and value required');
          const entry = Store.saveMemory(args.key, args.value);
          result = { saved: entry };
        } else if (action === 'delete') {
          if (!args.key) throw new Error('key required');
          Store.deleteMemory(args.key);
          result = { deleted: args.key };
        } else {
          const all = Store.getMemories();
          if (args.key) {
            const q = String(args.key).toLowerCase();
            result = { matches: all.filter(m => m.key.toLowerCase().includes(q) || m.value.toLowerCase().includes(q)) };
          } else {
            result = { memories: all };
          }
        }
        break;
      }

      case 'calculate': {
        const val = safeEvalMath(args.expression);
        result = { expression: args.expression, value: val };
        break;
      }

      case 'set_timer': {
        const secs = Math.max(1, Math.min(86400, Number(args.seconds) || 10));
        const label = String(args.label || 'Timer').slice(0, 60);
        const fireAt = Date.now() + secs * 1000;
        const timerId = setTimeout(() => {
          if (hooks.onTimerDone) hooks.onTimerDone({ label, seconds: secs });
        }, secs * 1000);
        activeTimers.push({ id: timerId, label, fireAt });
        result = { scheduled: true, label, seconds: secs, firesAt: new Date(fireAt).toLocaleTimeString() };
        break;
      }

      case 'get_current_time': {
        const now = new Date();
        result = {
          iso: now.toISOString(),
          localString: now.toLocaleString(),
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        };
        break;
      }

      case 'switch_agent_mode': {
        const mode = String(args.mode || 'assistant');
        if (!AGENT_MODES[mode]) throw new Error('Unknown mode: ' + mode);
        Store.updateSettings({ agentMode: mode });
        result = { activeMode: mode, label: AGENT_MODES[mode].label };
        break;
      }

      default:
        throw new Error('Unknown tool: ' + name);
    }
  } catch (err) {
    ok = false;
    result = { error: err.message || String(err) };
  }

  const ms = Math.round(performance.now() - t0);
  Store.updateExec(exec.id, {
    status: ok ? 'ok' : 'err',
    ms,
    result: JSON.stringify(result).slice(0, 140),
  });
  if (hooks.onLog) hooks.onLog(`[CMD] ${ok ? 'OK' : 'ERR'} ${name} (${ms}ms)`, ok ? 'ok' : 'err');
  return result;
}
