import {
  React,
  createRoot,
  ReactFlow,
  ReactFlowProvider,
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  Position,
  MarkerType,
  useNodesState,
  useEdgesState,
  useReactFlow,
  dagre,
} from "./vendor/xyflow_dagre.js";

const h = React.createElement;
const { useEffect, useMemo, useRef, useCallback } = React;

const WIRE_PALETTE = {
  ok: { stroke: "#4ade80", animated: true, dash: "6 4", width: 2.2 },
  bad: { stroke: "#f87171", animated: true, dash: "6 4", width: 2.2 },
  ask: { stroke: "#fbbf24", animated: true, dash: "6 4", width: 2.2 },
  strict_unprov: { stroke: "#fb923c", animated: false, dash: "5 5", width: 1.9 },
  cond: { stroke: "#6ba8c9", animated: true, dash: "5 4", width: 1.9 },
  idle: { stroke: "#9c8e82", animated: false, dash: undefined, width: 1.8 },
  dim: { stroke: "#5d534b", animated: false, dash: "4 5", width: 1.5 },
};

function makeEdgeStyle(wireKey) {
  const p = WIRE_PALETTE[wireKey] || WIRE_PALETTE.dim;
  return {
    animated: p.animated,
    style: {
      stroke: p.stroke,
      strokeWidth: p.width,
      strokeDasharray: p.animated ? undefined : p.dash,
    },
    markerEnd: {
      type: MarkerType.ArrowClosed,
      color: p.stroke,
      width: 14,
      height: 14,
    },
  };
}

function StageNode({ data }) {
  return h(
    "div",
    {
      className: [
        "xy-ckt-node",
        `is-${data.role}`,
        data.outState ? `is-out-${data.outState}` : "",
        data.isOpen ? "is-open" : "",
        data.isSelectedLane ? "is-lane-sel" : "",
        data.isDimmed ? "is-dimmed" : "",
        data.readOnly ? "is-ro" : "",
      ]
        .filter(Boolean)
        .join(" "),
      "data-spot-role": data.spotRole || undefined,
      onClick: (ev) => {
        ev.stopPropagation();
        if (data.readOnly) {
          data.onSelectLane?.(data.laneIdx);
          return;
        }
        data.onOpenPop?.(data.laneIdx, data.popKey);
      },
      title: data.readOnly ? data.label : `Click to edit ${data.caption}`,
    },
    data.hasTarget ? h(Handle, { type: "target", position: Position.Left, className: "xy-ckt-handle" }) : null,
    h(
      "div",
      { className: "xy-ckt-cap-row" },
      h("span", { className: "xy-ckt-cap" }, data.caption),
      data.removable && !data.readOnly
        ? h(
            "button",
            {
              type: "button",
              className: "xy-lane-del",
              title: "Remove rule from set",
              onClick: (ev) => {
                ev.stopPropagation();
                data.onRemoveLane?.(data.laneIdx);
              },
            },
            "×"
          )
        : null
    ),
    h(
      "strong",
      { className: `xy-ckt-val${data.mono ? " mono" : ""}` },
      data.label,
      data.readOnly ? "" : " ▾"
    ),
    data.hasSource ? h(Handle, { type: "source", position: Position.Right, className: "xy-ckt-handle" }) : null
  );
}

function TriggerNode({ data }) {
  return h(
    "div",
    {
      className: [
        "xy-ckt-trigger",
        data.isOpen ? "is-open" : "",
        data.isBadge ? "is-badge" : "",
        data.isAddLane ? "is-add-lane" : "",
        data.isDimmed ? "is-dimmed" : "",
      ]
        .filter(Boolean)
        .join(" "),
      onClick: (ev) => {
        if (data.isBadge || data.readOnly) return;
        ev.stopPropagation();
        if (data.isAddLane) {
          data.onAddLane?.();
          return;
        }
        data.onOpenPop?.(data.laneIdx, data.popKey);
      },
      title: data.isBadge
        ? "Verified via shellcanon AST prefix"
        : data.isAddLane
          ? "Add another parallel rule to this Rule Set"
          : "Optional: add a When condition (time, branch, unattended, Web/DM)",
    },
    data.hasTarget !== false ? h(Handle, { type: "target", position: Position.Left, className: "xy-ckt-handle" }) : null,
    h("span", { className: data.isBadge ? "mono" : "" }, data.label),
    data.hasSource !== false ? h(Handle, { type: "source", position: Position.Right, className: "xy-ckt-handle" }) : null
  );
}

function CondNode({ data }) {
  return h(
    "div",
    {
      className: [
        "xy-ckt-cond",
        data.isOpen ? "is-open" : "",
        data.negated ? "is-neg" : "",
        data.isDimmed ? "is-dimmed" : "",
        data.readOnly ? "is-ro" : "",
      ]
        .filter(Boolean)
        .join(" "),
      onClick: (ev) => {
        if (data.readOnly) return;
        ev.stopPropagation();
        data.onOpenPop?.(data.laneIdx, `cond:${data.gi}:${data.ci}`);
      },
      title: data.readOnly ? data.label : "Click to edit condition · + chains AND",
    },
    h(Handle, { type: "target", position: Position.Left, className: "xy-ckt-handle" }),
    !data.readOnly
      ? h(
          "button",
          {
            type: "button",
            className: `xy-cond-neg${data.negated ? " is-not" : ""}`,
            title: "Toggle IS / NOT",
            onClick: (ev) => {
              ev.stopPropagation();
              data.onToggleNegate?.(data.laneIdx, data.gi, data.ci);
            },
          },
          data.negated ? "NOT" : "IS"
        )
      : null,
    h("span", { className: "xy-cond-lbl" }, data.cleanLabel),
    data.subRuleValue
      ? h(
          "button",
          {
            type: "button",
            className: "xy-cond-mini",
            title: "Inspect referenced rule",
            onClick: (ev) => {
              ev.stopPropagation();
              data.onJumpSubRule?.(data.subRuleValue);
            },
          },
          "↗"
        )
      : null,
    !data.readOnly
      ? h(
          "button",
          {
            type: "button",
            className: "xy-cond-mini is-plus",
            title: "Append AND condition",
            onClick: (ev) => {
              ev.stopPropagation();
              data.onOpenPop?.(data.laneIdx, `add_and:${data.gi}`);
            },
          },
          "+"
        )
      : null,
    !data.readOnly
      ? h(
          "button",
          {
            type: "button",
            className: "xy-cond-mini is-del",
            title: "Remove condition",
            onClick: (ev) => {
              ev.stopPropagation();
              data.onDeleteCond?.(data.laneIdx, data.gi, data.ci);
            },
          },
          "×"
        )
      : null,
    h(Handle, { type: "source", position: Position.Right, className: "xy-ckt-handle" })
  );
}

function HubNode({ data }) {
  return h(
    "div",
    { className: `xy-ckt-verdict is-${data.outState || "idle"}${data.isInputHub ? " is-hub-in" : ""}` },
    data.hasTarget ? h(Handle, { type: "target", position: Position.Left, className: "xy-ckt-handle" }) : null,
    h("span", null, data.label),
    data.hasSource ? h(Handle, { type: "source", position: Position.Right, className: "xy-ckt-handle" }) : null
  );
}

const NODE_TYPES = {
  ruleStage: StageNode,
  ruleTrigger: TriggerNode,
  ruleCond: CondNode,
  ruleHub: HubNode,
};

function normalizeLanesFromModel(model) {
  if (Array.isArray(model.lanes) && model.lanes.length > 0) {
    return model.lanes;
  }
  return [
    {
      idx: 0,
      selected: true,
      mode: model.mode || "universal",
      readOnly: Boolean(model.readOnly),
      activePop: model.activePop || "",
      whoCaption: "1 · Who",
      whoLabel: model.whoLabel || "All agents",
      groups: model.groups || [],
      actionCaption: model.actionCaption || "2 · Guard",
      actionLabel: model.actionLabel || "Choose…",
      actionRole: model.actionRole || "what",
      outcomeCaption: model.outcomeCaption || "3 · Outcome",
      outcomeLabel: model.outcomeLabel || model.outLabel || "✕ Block",
      outState: model.outState || "bad",
      wireKey: model.wireKey || "bad",
      isDimmed: false,
      removable: false,
    },
  ];
}

function appendSingleLaneNodesAndEdges(lane, multiMode, rawNodes, rawEdges, callbacks) {
  const pfx = `L${lane.idx}`;
  const whoId = `${pfx}-who`;
  const actId = `${pfx}-act`;
  const outId = `${pfx}-out`;
  const isSel = Boolean(lane.selected);
  const activePop = isSel ? lane.activePop || "" : "";
  const isDimmed = Boolean(lane.isDimmed);

  const wireKey = isDimmed ? "dim" : lane.wireKey || "idle";
  const condEdgeCfg = makeEdgeStyle(wireKey === "dim" ? "dim" : wireKey === "idle" ? "cond" : wireKey);
  const mainEdgeCfg = makeEdgeStyle(wireKey);
  const labelStyle = { fill: "#d8cec4", fontSize: 10, fontWeight: 700, fontFamily: "'JetBrains Mono', monospace" };
  const labelBgStyle = { fill: "#1c1715", stroke: "#3a302b", strokeWidth: 1 };

  rawNodes.push({
    id: whoId,
    type: "ruleStage",
    width: 158,
    height: 56,
    deletable: false,
    data: {
      laneIdx: lane.idx,
      role: "who",
      spotRole: "who",
      popKey: "who",
      caption: lane.whoCaption || (multiMode ? `Rule ${lane.idx + 1} · Who` : "1 · Who"),
      label: lane.whoLabel || "All agents",
      hasTarget: multiMode,
      hasSource: true,
      isOpen: activePop === "who",
      isSelectedLane: multiMode && isSel,
      isDimmed,
      readOnly: lane.readOnly,
      ...callbacks,
    },
  });

  const groups = lane.groups || [];
  if (lane.mode === "proven_grant") {
    const astId = `${pfx}-ast`;
    rawNodes.push({
      id: astId,
      type: "ruleTrigger",
      width: 118,
      height: 32,
      deletable: false,
      data: { laneIdx: lane.idx, label: "AST prefix", isBadge: true, isDimmed, readOnly: true },
    });
    rawEdges.push({ id: `e-${whoId}-${astId}`, source: whoId, target: astId, type: "smoothstep", ...mainEdgeCfg });
    rawEdges.push({ id: `e-${astId}-${actId}`, source: astId, target: actId, type: "smoothstep", ...mainEdgeCfg });
  } else if (!groups.length) {
    if (!lane.readOnly) {
      const whenId = `${pfx}-when`;
      rawNodes.push({
        id: whenId,
        type: "ruleTrigger",
        width: 74,
        height: 30,
        deletable: false,
        data: {
          laneIdx: lane.idx,
          label: "+ if…",
          popKey: "add_cond",
          isOpen: activePop === "add_cond",
          isDimmed,
          readOnly: false,
          ...callbacks,
        },
      });
      rawEdges.push({ id: `e-${whoId}-${whenId}`, source: whoId, target: whenId, type: "smoothstep", ...mainEdgeCfg });
      rawEdges.push({ id: `e-${whenId}-${actId}`, source: whenId, target: actId, type: "smoothstep", ...mainEdgeCfg });
    } else {
      rawEdges.push({ id: `e-${whoId}-${actId}`, source: whoId, target: actId, type: "smoothstep", ...mainEdgeCfg });
    }
  } else {
    const multiOr = groups.length > 1;
    groups.forEach((grp, gi) => {
      grp.forEach((c, ci) => {
        const cid = `${pfx}-cond-${gi}-${ci}`;
        rawNodes.push({
          id: cid,
          type: "ruleCond",
          width: 192,
          height: 44,
          deletable: !lane.readOnly,
          data: {
            laneIdx: lane.idx,
            gi,
            ci,
            negated: Boolean(c.negated),
            cleanLabel: c.cleanLabel,
            label: c.label,
            subRuleValue: c.subRuleValue || "",
            isOpen: activePop === `cond:${gi}:${ci}` || activePop === `add_and:${gi}`,
            isDimmed,
            readOnly: lane.readOnly,
            ...callbacks,
          },
        });
        if (ci === 0) {
          rawEdges.push({
            id: `e-${whoId}-${cid}`,
            source: whoId,
            target: cid,
            type: "smoothstep",
            label: multiOr ? "OR" : "IF",
            labelStyle,
            labelBgStyle,
            labelBgPadding: [5, 2],
            labelBgBorderRadius: 5,
            ...condEdgeCfg,
          });
        } else {
          const prevId = `${pfx}-cond-${gi}-${ci - 1}`;
          rawEdges.push({
            id: `e-${prevId}-${cid}`,
            source: prevId,
            target: cid,
            type: "smoothstep",
            label: "AND",
            labelStyle,
            labelBgStyle,
            labelBgPadding: [5, 2],
            labelBgBorderRadius: 5,
            ...condEdgeCfg,
          });
        }
      });
      if (grp.length > 0) {
        const lastId = `${pfx}-cond-${gi}-${grp.length - 1}`;
        rawEdges.push({ id: `e-${lastId}-${actId}`, source: lastId, target: actId, type: "smoothstep", ...mainEdgeCfg });
      }
    });
  }

  rawNodes.push({
    id: actId,
    type: "ruleStage",
    width: 210,
    height: 56,
    deletable: false,
    data: {
      laneIdx: lane.idx,
      role: lane.actionRole || "what",
      spotRole: "what",
      popKey: "action",
      caption: lane.actionCaption || (multiMode ? "Guard" : "2 · What to guard"),
      label: lane.actionLabel || "*",
      mono: true,
      hasTarget: true,
      hasSource: true,
      isOpen: activePop === "action",
      isSelectedLane: multiMode && isSel,
      isDimmed,
      readOnly: lane.readOnly,
      ...callbacks,
    },
  });

  rawNodes.push({
    id: outId,
    type: "ruleStage",
    width: 174,
    height: 56,
    deletable: false,
    data: {
      laneIdx: lane.idx,
      role: "outcome",
      spotRole: "where",
      popKey: "wall",
      caption: lane.outcomeCaption || (multiMode ? "Rule effect" : "3 · Outcome"),
      label: lane.outcomeLabel || "✕ Block",
      outState: lane.outState || "bad",
      hasTarget: true,
      hasSource: multiMode,
      isOpen: activePop === "wall",
      isSelectedLane: multiMode && isSel,
      isDimmed,
      removable: Boolean(lane.removable),
      readOnly: lane.readOnly,
      ...callbacks,
    },
  });

  rawEdges.push({ id: `e-${actId}-${outId}`, source: actId, target: outId, type: "smoothstep", ...mainEdgeCfg });
  return { whoId, outId, wireKey };
}

function buildGraphSpec(model, callbacks) {
  const lanes = normalizeLanesFromModel(model);
  const multiMode = lanes.length > 1 || Boolean(model.isMultiSet);
  const rawNodes = [];
  const rawEdges = [];

  if (!multiMode) {
    appendSingleLaneNodesAndEdges(lanes[0], false, rawNodes, rawEdges, callbacks);
  } else {
    const inId = "hub-call";
    const verdictId = "hub-verdict";
    rawNodes.push({
      id: inId,
      type: "ruleHub",
      width: 132,
      height: 42,
      deletable: false,
      data: {
        label: model.hubInputLabel || "Agent call",
        outState: "idle",
        isInputHub: true,
        hasTarget: false,
        hasSource: true,
      },
    });
    rawNodes.push({
      id: verdictId,
      type: "ruleHub",
      width: 158,
      height: 44,
      deletable: false,
      data: {
        label: model.combinedLabel || "Set Verdict",
        outState: model.combinedState || "bad",
        hasTarget: true,
        hasSource: false,
      },
    });

    for (const lane of lanes) {
      const { whoId, outId, wireKey } = appendSingleLaneNodesAndEdges(lane, true, rawNodes, rawEdges, callbacks);
      const laneEdge = makeEdgeStyle(wireKey);
      rawEdges.push({ id: `e-${inId}-${whoId}`, source: inId, target: whoId, type: "smoothstep", ...laneEdge });
      rawEdges.push({ id: `e-${outId}-${verdictId}`, source: outId, target: verdictId, type: "smoothstep", ...laneEdge });
    }

    if (model.canAddLane && !model.readOnly) {
      const addId = "lane-add-btn";
      rawNodes.push({
        id: addId,
        type: "ruleTrigger",
        width: 134,
        height: 34,
        deletable: false,
        data: {
          label: "+ Add rule",
          isAddLane: true,
          hasTarget: true,
          hasSource: false,
          readOnly: false,
          ...callbacks,
        },
      });
      rawEdges.push({ id: `e-${inId}-${addId}`, source: inId, target: addId, type: "smoothstep", ...makeEdgeStyle("dim") });
    }
  }

  const topologyKey = `${rawNodes.map((n) => n.id).join(",")}|${rawEdges.map((e) => e.id).join(",")}`;
  const contentKey = `${topologyKey}||${rawNodes
    .map((n) => `${n.id}:${n.data?.caption || ""}:${n.data?.label || ""}:${n.data?.outState || ""}:${n.data?.isOpen ? 1 : 0}:${n.data?.isSelectedLane ? 1 : 0}:${n.data?.isDimmed ? 1 : 0}`)
    .join("|")}||${rawEdges.map((e) => `${e.id}:${e.style?.stroke || ""}:${e.animated ? 1 : 0}`).join("|")}`;
  return { rawNodes, rawEdges, topologyKey, contentKey, multiMode, laneCount: lanes.length };
}

function applyDagreLayout(rawNodes, rawEdges, multiMode) {
  const g = new dagre.graphlib.Graph();
  g.setDefaultEdgeLabel(() => ({}));
  g.setGraph({
    rankdir: "LR",
    nodesep: multiMode ? 18 : 20,
    ranksep: multiMode ? 38 : 42,
    marginx: 16,
    marginy: 16,
  });

  for (const n of rawNodes) {
    g.setNode(n.id, { width: n.width || 168, height: n.height || 54 });
  }
  for (const e of rawEdges) {
    g.setEdge(e.source, e.target);
  }
  dagre.layout(g);

  return rawNodes.map((n) => {
    const pos = g.node(n.id);
    const w = n.width || 168;
    const ht = n.height || 54;
    return {
      ...n,
      style: { width: `${w}px`, height: `${ht}px` },
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
      position: {
        x: Math.round((pos?.x || 0) - w / 2),
        y: Math.round((pos?.y || 0) - ht / 2),
      },
    };
  });
}

function FlowCanvasInner({ model, callbacks }) {
  const { fitView } = useReactFlow();
  const cbRef = useRef(callbacks);
  cbRef.current = callbacks;

  const stableCallbacks = useMemo(
    () => ({
      onSelectLane: (...args) => cbRef.current?.onSelectLane?.(...args),
      onOpenPop: (...args) => cbRef.current?.onOpenPop?.(...args),
      onClosePop: (...args) => cbRef.current?.onClosePop?.(...args),
      onAddLane: (...args) => cbRef.current?.onAddLane?.(...args),
      onRemoveLane: (...args) => cbRef.current?.onRemoveLane?.(...args),
      onAddOrBranch: (...args) => cbRef.current?.onAddOrBranch?.(...args),
      onAppendAndToLane: (...args) => cbRef.current?.onAppendAndToLane?.(...args),
      onToggleNegate: (...args) => cbRef.current?.onToggleNegate?.(...args),
      onDeleteCond: (...args) => cbRef.current?.onDeleteCond?.(...args),
      onJumpSubRule: (...args) => cbRef.current?.onJumpSubRule?.(...args),
    }),
    []
  );

  const spec = useMemo(() => buildGraphSpec(model, stableCallbacks), [model, stableCallbacks]);
  const [nodes, setNodes, onNodesChange] = useNodesState([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState([]);
  const prevTopoRef = useRef("");
  const prevContentRef = useRef("");

  const runTidyLayout = useCallback(
    (animate = true) => {
      const laidOut = applyDagreLayout(spec.rawNodes, spec.rawEdges, spec.multiMode);
      setNodes(laidOut);
      setEdges(spec.rawEdges);
      requestAnimationFrame(() => {
        fitView({ padding: 0.1, maxZoom: 1.05, duration: animate ? 160 : 0 });
      });
    },
    [spec, setNodes, setEdges, fitView]
  );

  useEffect(() => {
    if (prevTopoRef.current !== spec.topologyKey) {
      const firstMount = prevTopoRef.current === "";
      prevTopoRef.current = spec.topologyKey;
      prevContentRef.current = spec.contentKey;
      const laidOut = applyDagreLayout(spec.rawNodes, spec.rawEdges, spec.multiMode);
      setNodes(laidOut);
      setEdges(spec.rawEdges);
      const t = setTimeout(() => {
        fitView({ padding: 0.1, maxZoom: 1.05, duration: firstMount ? 0 : 150 });
      }, 16);
      return () => clearTimeout(t);
    }
    if (prevContentRef.current === spec.contentKey) {
      return undefined;
    }
    prevContentRef.current = spec.contentKey;
    setNodes((cur) => {
      const byId = new Map(cur.map((n) => [n.id, n]));
      return spec.rawNodes.map((n) => {
        const old = byId.get(n.id);
        const w = n.width || 168;
        const ht = n.height || 54;
        return old
          ? {
              ...n,
              style: { width: `${w}px`, height: `${ht}px` },
              position: old.position,
              sourcePosition: Position.Right,
              targetPosition: Position.Left,
            }
          : n;
      });
    });
    setEdges(spec.rawEdges);
    return undefined;
  }, [spec, setNodes, setEdges, fitView]);

  const onConnect = useCallback(
    (params) => {
      if (model.readOnly) return;
      const mWho = String(params.source || "").match(/^L(\d+)-who$/);
      const mAct = String(params.target || "").match(/^L(\d+)-act$/);
      if (mWho && mAct && mWho[1] === mAct[1]) {
        callbacks.onAddOrBranch?.(Number(mWho[1]));
        return;
      }
      const mCond = String(params.source || "").match(/^L(\d+)-cond-(\d+)-(\d+)$/);
      if (mCond && mAct && mCond[1] === mAct[1]) {
        callbacks.onAppendAndToLane?.(Number(mCond[1]), Number(mCond[2]));
      }
    },
    [model.readOnly, callbacks]
  );

  const onNodesDelete = useCallback(
    (deleted) => {
      if (model.readOnly) return;
      for (const n of deleted) {
        const m = String(n.id || "").match(/^L(\d+)-cond-(\d+)-(\d+)$/);
        if (m) {
          callbacks.onDeleteCond?.(Number(m[1]), Number(m[2]), Number(m[3]));
          break;
        }
      }
    },
    [model.readOnly, callbacks]
  );

  const lanes = normalizeLanesFromModel(model);
  const activeLane = lanes.find((l) => l.selected) || lanes[0];
  const activeHasConds = !activeLane?.readOnly && activeLane?.mode === "universal" && (activeLane?.groups || []).length > 0;
  const showSingleAddSetBtn = !spec.multiMode && model.canAddLane && !model.readOnly;

  return h(
    "div",
    { className: "xy-ckt-wrap" },
    h(
      "div",
      { className: "xy-ckt-toolbar" },
      activeHasConds
        ? h(
            "button",
            {
              type: "button",
              className: "rb-mini-btn",
              title: "Add parallel OR condition branch to selected rule",
              onClick: () => callbacks.onAddOrBranch?.(activeLane.idx),
            },
            "+ OR"
          )
        : null,
      h(
        "button",
        {
          type: "button",
          className: "rb-mini-btn",
          title: "Tidy graph layout",
          onClick: () => runTidyLayout(true),
        },
        "Tidy"
      )
    ),
    showSingleAddSetBtn
      ? h(
          "button",
          {
            type: "button",
            className: "xy-add-set-pill",
            title: "Add a second rule lane to turn this into a Rule Set",
            onClick: () => callbacks.onAddLane?.(),
          },
          "+ Add rule (make Set)"
        )
      : null,
    h(
      ReactFlow,
      {
        nodes,
        edges,
        nodeTypes: NODE_TYPES,
        onNodesChange,
        onEdgesChange,
        onConnect,
        onNodesDelete,
        onPaneClick: () => {
          if (activeLane?.activePop) callbacks.onClosePop?.();
        },
        fitView: true,
        fitViewOptions: { padding: 0.1, maxZoom: 1.05 },
        minZoom: 0.4,
        maxZoom: 1.55,
        proOptions: { hideAttribution: true },
        nodesConnectable: !model.readOnly,
        elementsSelectable: true,
        panOnScroll: false,
        zoomOnScroll: true,
        zoomOnPinch: true,
        deleteKeyCode: ["Backspace", "Delete"],
      },
      h(Background, { variant: BackgroundVariant.Dots, gap: 18, size: 1, color: "rgba(232, 220, 208, 0.10)" }),
      h(Controls, { showInteractive: false, position: "bottom-right", className: "xy-ckt-controls" })
    )
  );
}

export function mountOrUpdateRuleFlowCanvas(hostEl, model, callbacks) {
  if (!hostEl) return;
  const lanes = normalizeLanesFromModel(model);
  const totalBranches = lanes.reduce((acc, l) => acc + Math.max(1, (l.groups || []).length), 0);
  const multiExtra = lanes.length > 1 || model.isMultiSet ? 34 : 0;
  const desiredHeight = Math.min(440, Math.max(204, 144 + totalBranches * 62 + multiExtra));
  hostEl.style.height = `${desiredHeight}px`;

  if (!hostEl.__xyRoot) {
    hostEl.__xyRoot = createRoot(hostEl);
  }
  hostEl.__xyRoot.render(
    h(
      ReactFlowProvider,
      null,
      h(FlowCanvasInner, { model, callbacks })
    )
  );
}
