(function () {
  "use strict";

  var dataEl = document.getElementById("spice-guard-report-data");
  if (!dataEl) return;

  var data;
  try {
    data = JSON.parse(dataEl.textContent || "null");
  } catch (_err) {
    return;
  }
  if (!data || typeof data !== "object") return;

  var existingSvg = document.querySelector("svg");
  var SVG_NS = existingSvg ? existingSvg.namespaceURI : null;

  function clearEl(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function svgEl(tag, attrs, text) {
    var el = SVG_NS
      ? document.createElementNS(SVG_NS, tag)
      : document.createElement(tag);
    if (attrs) {
      var keys = Object.keys(attrs);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        var v = attrs[k];
        if (v !== undefined && v !== null) {
          el.setAttribute(k, String(v));
        }
      }
    }
    if (text !== undefined && text !== null) {
      el.textContent = String(text);
    }
    return el;
  }

  function fmtNum(v, digits) {
    if (typeof v !== "number" || !isFinite(v)) return "n/a";
    var d = digits === undefined ? 4 : digits;
    var abs = Math.abs(v);
    if (abs === 0) return "0";
    if (abs >= 1e5 || abs < 1e-3) {
      return v.toExponential(Math.max(1, d - 1));
    }
    return Number(v.toPrecision(Math.max(2, d))).toString();
  }

  function mapAxisDisplayLabel(label) {
    if (label === "Time") return "时间";
    if (label === "Frequency") return "频率";
    if (label === "Voltage") return "电压";
    if (label === "Current") return "电流";
    if (label === "Magnitude") return "Bode 幅值";
    if (label === "Sweep") return "扫描变量";
    return label || "";
  }

  function fmtEng(v, unit) {
    if (typeof v !== "number" || !isFinite(v)) return "n/a";
    var u = unit || "";
    var abs = Math.abs(v);
    if (u === "Hz") {
      if (abs >= 1e6) return fmtNum(v / 1e6, 4) + " MHz";
      if (abs >= 1e3) return fmtNum(v / 1e3, 4) + " kHz";
      return fmtNum(v, 4) + " Hz";
    }
    if (u === "s") {
      if (abs > 0 && abs < 1e-6) return fmtNum(v * 1e9, 4) + " ns";
      if (abs > 0 && abs < 1e-3) return fmtNum(v * 1e6, 4) + " us";
      if (abs > 0 && abs < 1) return fmtNum(v * 1e3, 4) + " ms";
      return fmtNum(v, 4) + " s";
    }
    return fmtNum(v, 4) + (u ? " " + u : "");
  }

  function niceTicks(minVal, maxVal, count) {
    if (!isFinite(minVal) || !isFinite(maxVal)) return [0, 1];
    if (minVal === maxVal) {
      var pad = Math.abs(minVal) * 0.1 || 1;
      minVal -= pad;
      maxVal += pad;
    }
    var span = maxVal - minVal;
    var rough = span / Math.max(2, count || 5);
    var pow10 = Math.pow(10, Math.floor(Math.log10(rough)));
    var norm = rough / pow10;
    var step = (norm <= 1.5 ? 1 : norm <= 3 ? 2 : norm <= 7 ? 5 : 10) * pow10;
    var start = Math.ceil(minVal / step) * step;
    var ticks = [];
    for (var x = start; x <= maxVal + step * 1e-6; x += step) {
      ticks.push(Math.abs(x) < step * 1e-9 ? 0 : x);
      if (ticks.length > 16) break;
    }
    return ticks.length >= 2 ? ticks : [minVal, maxVal];
  }

  function logTicks(minVal, maxVal) {
    var lo = Math.floor(Math.log10(Math.max(minVal, 1e-12)));
    var hi = Math.ceil(Math.log10(Math.max(maxVal, 1e-11)));
    var ticks = [];
    for (var p = lo; p <= hi; p++) {
      var v = Math.pow(10, p);
      if (v >= minVal * 0.999 && v <= maxVal * 1.001) {
        ticks.push(v);
      }
    }
    return ticks.length >= 2 ? ticks : [minVal, maxVal];
  }

  function interpAt(xs, ys, targetX, isLog) {
    if (!xs || !ys || xs.length === 0 || xs.length !== ys.length) return null;
    if (xs.length === 1) return ys[0];
    if (targetX <= xs[0]) return ys[0];
    if (targetX >= xs[xs.length - 1]) return ys[xs.length - 1];
    var lo = 0;
    var hi = xs.length - 1;
    while (hi - lo > 1) {
      var mid = (lo + hi) >> 1;
      if (xs[mid] <= targetX) lo = mid;
      else hi = mid;
    }
    var x0 = xs[lo];
    var x1 = xs[hi];
    var y0 = ys[lo];
    var y1 = ys[hi];
    if (x1 === x0) return y0;
    var frac = isLog
      ? (Math.log10(targetX) - Math.log10(x0)) / (Math.log10(x1) - Math.log10(x0))
      : (targetX - x0) / (x1 - x0);
    return y0 + frac * (y1 - y0);
  }

  function buildPolylinePoints(xs, ys, mapX, mapY) {
    var parts = [];
    for (var i = 0; i < xs.length; i++) {
      var px = mapX(xs[i]);
      var py = mapY(ys[i]);
      if (isFinite(px) && isFinite(py)) {
        parts.push(px.toFixed(1) + "," + py.toFixed(1));
      }
    }
    return parts.join(" ");
  }

  function buildEnvelopePoints(xs, yMin, yMax, mapX, mapY) {
    var top = [];
    var bot = [];
    for (var i = 0; i < xs.length; i++) {
      var px = mapX(xs[i]);
      var pyTop = mapY(yMax[i]);
      var pyBot = mapY(yMin[i]);
      if (isFinite(px) && isFinite(pyTop) && isFinite(pyBot)) {
        top.push(px.toFixed(1) + "," + pyTop.toFixed(1));
        bot.push(px.toFixed(1) + "," + pyBot.toFixed(1));
      }
    }
    bot.reverse();
    return top.concat(bot).join(" ");
  }

  function addReadoutChip(container, label, value, color) {
    var span = document.createElement("span");
    if (color) {
      var dot = document.createElement("span");
      dot.className = "sg-swatch";
      dot.style.background = color;
      dot.style.marginRight = "5px";
      span.appendChild(dot);
    }
    var lbl = document.createElement("span");
    lbl.className = "sg-readout-muted";
    lbl.textContent = label + ": ";
    span.appendChild(lbl);
    var val = document.createElement("strong");
    val.textContent = value;
    span.appendChild(val);
    container.appendChild(span);
  }

  /* ========================== 1. WAVEFORM WORKBENCH ========================== */
  function initWaveforms() {
    var chartBox = document.getElementById("sg-wf-chart");
    var readoutEl = document.getElementById("sg-wf-readout");
    var metaEl = document.getElementById("sg-wf-meta");
    var probeSel = document.getElementById("sg-wf-probe");
    if (!chartBox || !data.waveforms || data.waveforms.length === 0) return;

    var cbNom = document.getElementById("sg-wf-nominal");
    var cbWorst = document.getElementById("sg-wf-worst");
    var cbEnv = document.getElementById("sg-wf-envelope");
    var cbAfterNom = document.getElementById("sg-wf-after-nominal");
    var cbAfterWorst = document.getElementById("sg-wf-after-worst");
    var cbThresh = document.getElementById("sg-wf-thresholds");
    var cbPhase = document.getElementById("sg-wf-phase");
    var phaseWrap = document.getElementById("sg-wf-phase-wrap");

    function getSelectedPair() {
      var idx = probeSel ? Number(probeSel.value) || 0 : 0;
      var bundle = data.waveforms[idx] || data.waveforms[0];
      var afterBundle = null;
      if (data.comparison && Array.isArray(data.comparison.afterWaveforms)) {
        for (var i = 0; i < data.comparison.afterWaveforms.length; i++) {
          var cand = data.comparison.afterWaveforms[i];
          if (cand && cand.probe === bundle.probe) {
            afterBundle = cand;
            break;
          }
        }
      }
      return { bundle: bundle, afterBundle: afterBundle };
    }

    function renderWaveform() {
      var pair = getSelectedPair();
      var b = pair.bundle;
      var a = pair.afterBundle;
      if (!b) return;

      var isAc = b.analysis === "ac";
      var hasPhase =
        isAc &&
        ((b.nominal && b.nominal.phaseDeg && b.nominal.phaseDeg.length > 0) ||
          (b.worstCorner && b.worstCorner.phaseDeg && b.worstCorner.phaseDeg.length > 0));
      if (phaseWrap) {
        phaseWrap.style.display = hasPhase ? "inline-flex" : "none";
      }

      var showNom = !cbNom || cbNom.checked;
      var showWorst = !cbWorst || cbWorst.checked;
      var showEnv = !cbEnv || cbEnv.checked;
      var showAfterNom = !!(a && a.nominal && (!cbAfterNom || cbAfterNom.checked));
      var showAfterWorst = !!(a && a.worstCorner && (!cbAfterWorst || cbAfterWorst.checked));
      var showThresh = !cbThresh || cbThresh.checked;
      var showPhase = !!(hasPhase && (!cbPhase || cbPhase.checked));

      if (metaEl) {
        var plotPts = b.nominal ? b.nominal.x.length : 0;
        metaEl.textContent =
          b.probe +
          " | " +
          b.analysis.toUpperCase() +
          " | 原始 " +
          b.rawPointCount +
          " 点（绘制 " +
          plotPts +
          (b.downsampled ? "，极值保留降采样" : "，无损全量") +
          "）";
      }

      var isLog = b.xScale === "log";
      var xMin = Infinity;
      var xMax = -Infinity;
      var yMin = Infinity;
      var yMax = -Infinity;

      function scanXY(xs, ys) {
        if (!xs || !ys) return;
        for (var i = 0; i < xs.length; i++) {
          var x = xs[i];
          var y = ys[i];
          if (isFinite(x) && (!isLog || x > 0)) {
            if (x < xMin) xMin = x;
            if (x > xMax) xMax = x;
          }
          if (isFinite(y)) {
            if (y < yMin) yMin = y;
            if (y > yMax) yMax = y;
          }
        }
      }

      if (showEnv && b.envelope) {
        scanXY(b.envelope.x, b.envelope.yMin);
        scanXY(b.envelope.x, b.envelope.yMax);
      }
      if (showNom && b.nominal) scanXY(b.nominal.x, b.nominal.y);
      if (showWorst && b.worstCorner) scanXY(b.worstCorner.x, b.worstCorner.y);
      if (showAfterNom && a && a.nominal) scanXY(a.nominal.x, a.nominal.y);
      if (showAfterWorst && a && a.worstCorner) scanXY(a.worstCorner.x, a.worstCorner.y);

      if (!isFinite(xMin) || !isFinite(xMax)) {
        if (b.nominal) scanXY(b.nominal.x, b.nominal.y);
      }
      if (!isFinite(xMin) || !isFinite(yMin)) {
        clearEl(chartBox);
        var msg = document.createElement("div");
        msg.className = "sg-empty";
        msg.textContent = "No visible waveform series selected.";
        chartBox.appendChild(msg);
        return;
      }

      // Include Y-axis LSL/USL lines in range when relevant
      var yThresholds = [];
      var xThresholds = [];
      var windows = [];
      var thList = b.thresholds || [];
      for (var tIdx = 0; tIdx < thList.length; tIdx++) {
        var th = thList[tIdx];
        if (th.windowStartS !== undefined && th.windowEndS !== undefined && !isLog) {
          windows.push({ start: th.windowStartS, end: th.windowEndS, id: th.limitId });
        }
        if (th.metric === "cutoff-hz" && isLog) {
          if (th.min !== undefined) xThresholds.push({ val: th.min, label: "LSL " + fmtEng(th.min, "Hz") });
          if (th.max !== undefined) xThresholds.push({ val: th.max, label: "USL " + fmtEng(th.max, "Hz") });
        } else if (
          th.metric === "value" ||
          th.metric === "min" ||
          th.metric === "max" ||
          th.metric === "avg" ||
          th.metric === "rms" ||
          (isAc && (th.metric === "gain-db" || th.metric === "magnitude"))
        ) {
          var toY = function (val) {
            if (isAc && th.metric === "magnitude" && val > 0) return 20 * Math.log10(val);
            return val;
          };
          if (th.min !== undefined) {
            var yvMin = toY(th.min);
            yThresholds.push({ val: yvMin, label: "LSL " + fmtNum(yvMin, 4) + " " + b.yUnit });
          }
          if (th.max !== undefined) {
            var yvMax = toY(th.max);
            yThresholds.push({ val: yvMax, label: "USL " + fmtNum(yvMax, 4) + " " + b.yUnit });
          }
        }
      }

      if (showThresh) {
        for (var k = 0; k < yThresholds.length; k++) {
          if (yThresholds[k].val < yMin) yMin = yThresholds[k].val;
          if (yThresholds[k].val > yMax) yMax = yThresholds[k].val;
        }
      }

      var yPad = (yMax - yMin) * 0.08 || (Math.abs(yMax) * 0.1 || 1);
      yMin -= yPad;
      yMax += yPad;
      if (xMin === xMax) {
        if (isLog) {
          xMin = xMin / 2;
          xMax = xMax * 2;
        } else {
          xMin -= 0.5;
          xMax += 0.5;
        }
      }

      var W = 880;
      var padL = 72;
      var padR = 24;
      var padT = 20;
      var mainH = showPhase ? 220 : 290;
      var gapH = showPhase ? 34 : 0;
      var phaseH = showPhase ? 130 : 0;
      var padB = 42;
      var H = padT + mainH + gapH + phaseH + padB;
      var plotW = W - padL - padR;

      var logMin = isLog ? Math.log10(xMin) : 0;
      var logMax = isLog ? Math.log10(xMax) : 1;
      function mapX(x) {
        if (isLog) {
          return padL + ((Math.log10(Math.max(x, 1e-15)) - logMin) / (logMax - logMin)) * plotW;
        }
        return padL + ((x - xMin) / (xMax - xMin)) * plotW;
      }
      function unmapX(px) {
        var frac = Math.max(0, Math.min(1, (px - padL) / plotW));
        return isLog ? Math.pow(10, logMin + frac * (logMax - logMin)) : xMin + frac * (xMax - xMin);
      }
      function mapY(y) {
        return padT + mainH - ((y - yMin) / (yMax - yMin)) * mainH;
      }

      var svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": b.probe + " waveform chart" });

      // Main panel background
      svg.appendChild(svgEl("rect", { x: padL, y: padT, width: plotW, height: mainH, fill: "#ffffff", stroke: "#cbd5e1", "stroke-width": 1 }));

      // Measurement windows shading
      if (showThresh) {
        for (var wi = 0; wi < windows.length; wi++) {
          var wx0 = Math.max(padL, mapX(windows[wi].start));
          var wx1 = Math.min(padL + plotW, mapX(windows[wi].end));
          if (wx1 > wx0) {
            svg.appendChild(svgEl("rect", { x: wx0.toFixed(1), y: padT, width: (wx1 - wx0).toFixed(1), height: mainH, fill: "#eff6ff", opacity: "0.7" }));
          }
        }
      }

      // X grid & ticks
      var xTicks = isLog ? logTicks(xMin, xMax) : niceTicks(xMin, xMax, 6);
      for (var xi = 0; xi < xTicks.length; xi++) {
        var gx = mapX(xTicks[xi]);
        svg.appendChild(svgEl("line", { x1: gx.toFixed(1), y1: padT, x2: gx.toFixed(1), y2: (padT + mainH).toFixed(1), stroke: "#e2e8f0", "stroke-width": 1 }));
        if (showPhase) {
          var pTop = padT + mainH + gapH;
          svg.appendChild(svgEl("line", { x1: gx.toFixed(1), y1: pTop, x2: gx.toFixed(1), y2: (pTop + phaseH).toFixed(1), stroke: "#e2e8f0", "stroke-width": 1 }));
        }
        var labelY = showPhase ? padT + mainH + gapH + phaseH + 18 : padT + mainH + 18;
        svg.appendChild(svgEl("text", { x: gx.toFixed(1), y: labelY, "text-anchor": "middle", "font-size": 10.5, fill: "#475569" }, fmtEng(xTicks[xi], b.xUnit)));
      }

      // Y grid & ticks
      var yTicks = niceTicks(yMin, yMax, 5);
      for (var yi = 0; yi < yTicks.length; yi++) {
        var gy = mapY(yTicks[yi]);
        svg.appendChild(svgEl("line", { x1: padL, y1: gy.toFixed(1), x2: padL + plotW, y2: gy.toFixed(1), stroke: "#e2e8f0", "stroke-width": 1 }));
        svg.appendChild(svgEl("text", { x: padL - 8, y: (gy + 3.5).toFixed(1), "text-anchor": "end", "font-size": 10.5, fill: "#475569" }, fmtNum(yTicks[yi], 4)));
      }

      // Axis labels
      svg.appendChild(svgEl("text", { x: padL + plotW / 2, y: H - 6, "text-anchor": "middle", "font-size": 11, fill: "#334155", "font-weight": "bold" }, mapAxisDisplayLabel(b.xLabel) + (b.xUnit ? " (" + b.xUnit + ")" : "") + (isLog ? " [log]" : "")));
      svg.appendChild(svgEl("text", { x: 16, y: padT + mainH / 2, "text-anchor": "middle", "font-size": 11, fill: "#334155", "font-weight": "bold", transform: "rotate(-90 16 " + (padT + mainH / 2) + ")" }, mapAxisDisplayLabel(b.yLabel) + (b.yUnit ? " (" + b.yUnit + ")" : "")));

      // Corner envelope polygon
      if (showEnv && b.envelope && b.envelope.x.length > 1) {
        svg.appendChild(svgEl("polygon", { points: buildEnvelopePoints(b.envelope.x, b.envelope.yMin, b.envelope.yMax, mapX, mapY), fill: "#38bdf8", opacity: "0.22", stroke: "#0284c7", "stroke-width": "0.6", "stroke-opacity": "0.45" }));
      }
      if (showEnv && a && a.envelope && a.envelope.x.length > 1 && (showAfterNom || showAfterWorst)) {
        svg.appendChild(svgEl("polygon", { points: buildEnvelopePoints(a.envelope.x, a.envelope.yMin, a.envelope.yMax, mapX, mapY), fill: "#14b8a6", opacity: "0.18", stroke: "#0d9488", "stroke-width": "0.6", "stroke-opacity": "0.45" }));
      }

      // Threshold lines (LSL/USL)
      if (showThresh) {
        for (var yt = 0; yt < yThresholds.length; yt++) {
          var ty = mapY(yThresholds[yt].val);
          if (ty >= padT && ty <= padT + mainH) {
            var isLslY = yThresholds[yt].label.indexOf("LSL") === 0;
            svg.appendChild(svgEl("line", { x1: padL, y1: ty.toFixed(1), x2: padL + plotW, y2: ty.toFixed(1), stroke: "#dc2626", "stroke-width": 1.4, "stroke-dasharray": "6,4" }));
            svg.appendChild(svgEl("text", { x: padL + plotW - 4, y: (isLslY ? ty + 11 : ty - 4).toFixed(1), "text-anchor": "end", "font-size": 10, fill: "#dc2626", "font-weight": "bold" }, yThresholds[yt].label));
          }
        }
        for (var xt = 0; xt < xThresholds.length; xt++) {
          var tx = mapX(xThresholds[xt].val);
          if (tx >= padL && tx <= padL + plotW) {
            var isLslX = xThresholds[xt].label.indexOf("LSL") === 0;
            svg.appendChild(svgEl("line", { x1: tx.toFixed(1), y1: padT, x2: tx.toFixed(1), y2: padT + mainH, stroke: "#dc2626", "stroke-width": 1.4, "stroke-dasharray": "6,4" }));
            svg.appendChild(svgEl("text", { x: (isLslX ? tx - 4 : tx + 4).toFixed(1), y: padT + 14, "text-anchor": isLslX ? "end" : "start", "font-size": 10, fill: "#dc2626", "font-weight": "bold" }, xThresholds[xt].label));
          }
        }
        // For AC cutoff-hz, show -3 dB reference line relative to nominal low-freq gain
        if (isAc && b.nominal && b.nominal.y.length > 0 && xThresholds.length > 0) {
          var minus3 = b.nominal.y[0] - 3.0103;
          var m3y = mapY(minus3);
          if (m3y >= padT && m3y <= padT + mainH) {
            svg.appendChild(svgEl("line", { x1: padL, y1: m3y.toFixed(1), x2: padL + plotW, y2: m3y.toFixed(1), stroke: "#94a3b8", "stroke-width": 1, "stroke-dasharray": "3,3" }));
            svg.appendChild(svgEl("text", { x: padL + 6, y: (m3y - 3).toFixed(1), "font-size": 9.5, fill: "#64748b" }, "-3 dB ref"));
          }
        }
      }

      // Main curves
      function drawTrace(trace, color, width, dash) {
        if (!trace || !trace.x || trace.x.length === 0) return;
        if (trace.x.length === 1) {
          svg.appendChild(svgEl("circle", { cx: mapX(trace.x[0]).toFixed(1), cy: mapY(trace.y[0]).toFixed(1), r: 5, fill: color }));
          return;
        }
        svg.appendChild(svgEl("polyline", { fill: "none", stroke: color, "stroke-width": width, "stroke-dasharray": dash || null, points: buildPolylinePoints(trace.x, trace.y, mapX, mapY) }));
      }
      if (showWorst && b.worstCorner) drawTrace(b.worstCorner, "#ea580c", 1.8, null);
      if (showNom && b.nominal) drawTrace(b.nominal, "#0284c7", 2.1, null);
      if (showAfterWorst && a && a.worstCorner) drawTrace(a.worstCorner, "#0f766e", 1.7, "5,3");
      if (showAfterNom && a && a.nominal) drawTrace(a.nominal, "#059669", 2.2, null);

      // Phase Bode panel for AC
      var pTopY = padT + mainH + gapH;
      var pMin = -180;
      var pMax = 180;
      function mapP(p) {
        return pTopY + phaseH - ((p - pMin) / (pMax - pMin)) * phaseH;
      }
      if (showPhase) {
        svg.appendChild(svgEl("rect", { x: padL, y: pTopY, width: plotW, height: phaseH, fill: "#ffffff", stroke: "#cbd5e1", "stroke-width": 1 }));
        var pTicks = [-180, -90, 0, 90, 180];
        for (var pi = 0; pi < pTicks.length; pi++) {
          var pgy = mapP(pTicks[pi]);
          svg.appendChild(svgEl("line", { x1: padL, y1: pgy.toFixed(1), x2: padL + plotW, y2: pgy.toFixed(1), stroke: "#e2e8f0", "stroke-width": 1 }));
          svg.appendChild(svgEl("text", { x: padL - 8, y: (pgy + 3.5).toFixed(1), "text-anchor": "end", "font-size": 10, fill: "#475569" }, pTicks[pi] + "°"));
        }
        svg.appendChild(svgEl("text", { x: 16, y: pTopY + phaseH / 2, "text-anchor": "middle", "font-size": 11, fill: "#334155", "font-weight": "bold", transform: "rotate(-90 16 " + (pTopY + phaseH / 2) + ")" }, "Bode 相位 (°)"));

        if (showEnv && b.envelope && b.envelope.phaseMinDeg && b.envelope.phaseMaxDeg) {
          svg.appendChild(svgEl("polygon", { points: buildEnvelopePoints(b.envelope.x, b.envelope.phaseMinDeg, b.envelope.phaseMaxDeg, mapX, mapP), fill: "#818cf8", opacity: "0.2" }));
        }
        if (showWorst && b.worstCorner && b.worstCorner.phaseDeg) {
          svg.appendChild(svgEl("polyline", { fill: "none", stroke: "#ea580c", "stroke-width": 1.6, points: buildPolylinePoints(b.worstCorner.x, b.worstCorner.phaseDeg, mapX, mapP) }));
        }
        if (showNom && b.nominal && b.nominal.phaseDeg) {
          svg.appendChild(svgEl("polyline", { fill: "none", stroke: "#4f46e5", "stroke-width": 1.9, points: buildPolylinePoints(b.nominal.x, b.nominal.phaseDeg, mapX, mapP) }));
        }
        if (showAfterNom && a && a.nominal && a.nominal.phaseDeg) {
          svg.appendChild(svgEl("polyline", { fill: "none", stroke: "#059669", "stroke-width": 1.9, points: buildPolylinePoints(a.nominal.x, a.nominal.phaseDeg, mapX, mapP) }));
        }
      }

      // Hover crosshair overlay
      var crossLine = svgEl("line", { x1: padL, y1: padT, x2: padL, y2: showPhase ? pTopY + phaseH : padT + mainH, stroke: "#0f172a", "stroke-width": 1, "stroke-dasharray": "3,3", visibility: "hidden" });
      var crossDotNom = svgEl("circle", { cx: 0, cy: 0, r: 4, fill: "#0284c7", stroke: "#ffffff", "stroke-width": 1.5, visibility: "hidden" });
      var crossDotWorst = svgEl("circle", { cx: 0, cy: 0, r: 4, fill: "#ea580c", stroke: "#ffffff", "stroke-width": 1.5, visibility: "hidden" });
      var crossDotAfter = svgEl("circle", { cx: 0, cy: 0, r: 4, fill: "#059669", stroke: "#ffffff", "stroke-width": 1.5, visibility: "hidden" });
      svg.appendChild(crossLine);
      svg.appendChild(crossDotNom);
      svg.appendChild(crossDotWorst);
      svg.appendChild(crossDotAfter);

      var overlay = svgEl("rect", { x: padL, y: padT, width: plotW, height: (showPhase ? pTopY + phaseH : padT + mainH) - padT, fill: "transparent", style: "cursor: crosshair;" });
      svg.appendChild(overlay);

      function updateHover(clientX) {
        var rect = svg.getBoundingClientRect();
        if (!rect || rect.width <= 0) return;
        var svgX = ((clientX - rect.left) / rect.width) * W;
        if (svgX < padL || svgX > padL + plotW) return;
        var targetX = unmapX(svgX);
        var cx = mapX(targetX);
        crossLine.setAttribute("x1", cx.toFixed(1));
        crossLine.setAttribute("x2", cx.toFixed(1));
        crossLine.setAttribute("visibility", "visible");

        if (readoutEl) {
          clearEl(readoutEl);
          addReadoutChip(readoutEl, b.xLabel, fmtEng(targetX, b.xUnit), null);

          if (showNom && b.nominal) {
            var yn = interpAt(b.nominal.x, b.nominal.y, targetX, isLog);
            if (yn !== null) {
              crossDotNom.setAttribute("cx", cx.toFixed(1));
              crossDotNom.setAttribute("cy", mapY(yn).toFixed(1));
              crossDotNom.setAttribute("visibility", "visible");
              var txtN = fmtNum(yn, 4) + " " + b.yUnit;
              if (isAc) {
                var lin = Math.pow(10, yn / 20);
                txtN += " (" + fmtNum(lin, 4) + " V/V)";
                if (b.nominal.phaseDeg) {
                  var pn = interpAt(b.nominal.x, b.nominal.phaseDeg, targetX, isLog);
                  if (pn !== null) txtN += ", " + fmtNum(pn, 3) + "°";
                }
              }
              addReadoutChip(readoutEl, "标称", txtN, "#0284c7");
            }
          } else {
            crossDotNom.setAttribute("visibility", "hidden");
          }

          if (showWorst && b.worstCorner) {
            var yw = interpAt(b.worstCorner.x, b.worstCorner.y, targetX, isLog);
            if (yw !== null) {
              crossDotWorst.setAttribute("cx", cx.toFixed(1));
              crossDotWorst.setAttribute("cy", mapY(yw).toFixed(1));
              crossDotWorst.setAttribute("visibility", "visible");
              addReadoutChip(readoutEl, "最差 (" + b.worstCorner.caseId + ")", fmtNum(yw, 4) + " " + b.yUnit, "#ea580c");
            }
          } else {
            crossDotWorst.setAttribute("visibility", "hidden");
          }

          if (showEnv && b.envelope) {
            var elow = interpAt(b.envelope.x, b.envelope.yMin, targetX, isLog);
            var ehigh = interpAt(b.envelope.x, b.envelope.yMax, targetX, isLog);
            if (elow !== null && ehigh !== null) {
              addReadoutChip(readoutEl, "角点包络", "[" + fmtNum(elow, 4) + ", " + fmtNum(ehigh, 4) + "] " + b.yUnit, "#38bdf8");
            }
          }

          if (showAfterNom && a && a.nominal) {
            var ya = interpAt(a.nominal.x, a.nominal.y, targetX, isLog);
            if (ya !== null) {
              crossDotAfter.setAttribute("cx", cx.toFixed(1));
              crossDotAfter.setAttribute("cy", mapY(ya).toFixed(1));
              crossDotAfter.setAttribute("visibility", "visible");
              addReadoutChip(readoutEl, "修正后", fmtNum(ya, 4) + " " + b.yUnit, "#059669");
            }
          } else {
            crossDotAfter.setAttribute("visibility", "hidden");
          }
        }
      }

      overlay.addEventListener("mousemove", function (evt) { updateHover(evt.clientX); });
      overlay.addEventListener("mouseleave", function () {
        crossLine.setAttribute("visibility", "hidden");
        crossDotNom.setAttribute("visibility", "hidden");
        crossDotWorst.setAttribute("visibility", "hidden");
        crossDotAfter.setAttribute("visibility", "hidden");
      });

      clearEl(chartBox);
      chartBox.appendChild(svg);
    }

    var controls = [probeSel, cbNom, cbWorst, cbEnv, cbAfterNom, cbAfterWorst, cbThresh, cbPhase];
    for (var ci = 0; ci < controls.length; ci++) {
      if (controls[ci]) controls[ci].addEventListener("change", renderWaveform);
    }
    renderWaveform();
  }

  /* ========================== 2. MONTE CARLO HISTOGRAM ========================== */
  function initHistograms() {
    var chartBox = document.getElementById("sg-hist-chart");
    var readoutEl = document.getElementById("sg-hist-readout");
    var limitSel = document.getElementById("sg-hist-limit");
    var cbBefore = document.getElementById("sg-hist-before");
    var cbAfter = document.getElementById("sg-hist-after");
    if (!chartBox || !data.histograms || data.histograms.length === 0) return;

    function renderHistogram() {
      var idx = limitSel ? Number(limitSel.value) || 0 : 0;
      var h = data.histograms[idx] || data.histograms[0];
      if (!h || !h.bins || h.bins.length === 0) return;

      var showBefore = !cbBefore || cbBefore.checked;
      var showAfter = !!(h.after && (!cbAfter || cbAfter.checked));

      var W = 880;
      var H = 300;
      var padL = 64;
      var padR = 24;
      var padT = 26;
      var padB = 46;
      var plotW = W - padL - padR;
      var plotH = H - padT - padB;

      var xMin = h.bins[0].x0;
      var xMax = h.bins[h.bins.length - 1].x1;
      if (h.lsl !== undefined && h.lsl < xMin) xMin = h.lsl;
      if (h.usl !== undefined && h.usl > xMax) xMax = h.usl;
      var xPad = (xMax - xMin) * 0.04 || 1e-6;
      xMin -= xPad;
      xMax += xPad;

      var maxCount = 1;
      for (var i = 0; i < h.bins.length; i++) {
        if (showBefore && h.bins[i].beforeCount > maxCount) maxCount = h.bins[i].beforeCount;
        if (showAfter && h.bins[i].afterCount && h.bins[i].afterCount > maxCount) {
          maxCount = h.bins[i].afterCount;
        }
      }
      var yMax = Math.ceil(maxCount * 1.15);

      function mapX(x) {
        return padL + ((x - xMin) / (xMax - xMin)) * plotW;
      }
      function mapY(c) {
        return padT + plotH - (c / yMax) * plotH;
      }

      var svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": h.limitId + " Monte Carlo histogram" });
      svg.appendChild(svgEl("rect", { x: padL, y: padT, width: plotW, height: plotH, fill: "#ffffff", stroke: "#cbd5e1", "stroke-width": 1 }));

      // In-spec pass window shading
      if (h.lsl !== undefined || h.usl !== undefined) {
        var passL = h.lsl !== undefined ? Math.max(padL, mapX(h.lsl)) : padL;
        var passR = h.usl !== undefined ? Math.min(padL + plotW, mapX(h.usl)) : padL + plotW;
        if (passR > passL) {
          svg.appendChild(svgEl("rect", { x: passL.toFixed(1), y: padT, width: (passR - passL).toFixed(1), height: plotH, fill: "#ecfdf5", opacity: "0.7" }));
        }
      }

      // Y grid & ticks
      var yTicks = niceTicks(0, yMax, 5);
      for (var yi = 0; yi < yTicks.length; yi++) {
        if (yTicks[yi] < 0) continue;
        var gy = mapY(yTicks[yi]);
        svg.appendChild(svgEl("line", { x1: padL, y1: gy.toFixed(1), x2: padL + plotW, y2: gy.toFixed(1), stroke: "#e2e8f0", "stroke-width": 1 }));
        svg.appendChild(svgEl("text", { x: padL - 8, y: (gy + 3.5).toFixed(1), "text-anchor": "end", "font-size": 10.5, fill: "#475569" }, Math.round(yTicks[yi])));
      }

      // X ticks
      var xTicks = niceTicks(xMin, xMax, 6);
      for (var xi = 0; xi < xTicks.length; xi++) {
        var gx = mapX(xTicks[xi]);
        svg.appendChild(svgEl("line", { x1: gx.toFixed(1), y1: padT, x2: gx.toFixed(1), y2: padT + plotH, stroke: "#f1f5f9", "stroke-width": 1 }));
        svg.appendChild(svgEl("text", { x: gx.toFixed(1), y: padT + plotH + 18, "text-anchor": "middle", "font-size": 10.5, fill: "#475569" }, fmtNum(xTicks[xi], 4)));
      }

      svg.appendChild(svgEl("text", { x: padL + plotW / 2, y: H - 6, "text-anchor": "middle", "font-size": 11, fill: "#334155", "font-weight": "bold" }, h.limitId + (h.unit ? " (" + h.unit + ")" : "")));
      svg.appendChild(svgEl("text", { x: 16, y: padT + plotH / 2, "text-anchor": "middle", "font-size": 11, fill: "#334155", "font-weight": "bold", transform: "rotate(-90 16 " + (padT + plotH / 2) + ")" }, "样本数"));

      // Histogram bars
      for (var bi = 0; bi < h.bins.length; bi++) {
        (function (bin) {
          var bx0 = mapX(bin.x0);
          var bx1 = mapX(bin.x1);
          var bw = Math.max(2, bx1 - bx0 - 1.5);
          var mid = 0.5 * (bin.x0 + bin.x1);
          var outOfSpec =
            (h.lsl !== undefined && mid < h.lsl) || (h.usl !== undefined && mid > h.usl);

          if (showBefore && bin.beforeCount > 0) {
            var bh = plotH - (mapY(bin.beforeCount) - padT);
            svg.appendChild(
              svgEl("rect", {
                x: (bx0 + 0.75).toFixed(1),
                y: mapY(bin.beforeCount).toFixed(1),
                width: bw.toFixed(1),
                height: Math.max(0, bh).toFixed(1),
                fill: outOfSpec ? "#ef4444" : "#3b82f6",
                opacity: showAfter ? "0.52" : "0.82",
                stroke: outOfSpec ? "#b91c1c" : "#1d4ed8",
                "stroke-width": 0.7,
              })
            );
          }
          if (showAfter && bin.afterCount && bin.afterCount > 0) {
            var ah = plotH - (mapY(bin.afterCount) - padT);
            svg.appendChild(
              svgEl("rect", {
                x: (bx0 + 0.75).toFixed(1),
                y: mapY(bin.afterCount).toFixed(1),
                width: bw.toFixed(1),
                height: Math.max(0, ah).toFixed(1),
                fill: "#10b981",
                opacity: "0.62",
                stroke: "#047857",
                "stroke-width": 0.9,
              })
            );
          }

          var hit = svgEl("rect", {
            x: bx0.toFixed(1),
            y: padT,
            width: Math.max(2, bx1 - bx0).toFixed(1),
            height: plotH,
            fill: "transparent",
            style: "cursor: pointer;",
          });
          hit.addEventListener("mouseenter", function () {
            if (!readoutEl) return;
            clearEl(readoutEl);
            var u = h.unit ? " " + h.unit : "";
            addReadoutChip(readoutEl, "区间", "[" + fmtNum(bin.x0, 4) + ", " + fmtNum(bin.x1, 4) + "]" + u, null);
            if (showBefore) {
              var pctB = h.beforeSampleCount > 0 ? ((bin.beforeCount / h.beforeSampleCount) * 100).toFixed(1) + "%" : "0%";
              addReadoutChip(readoutEl, "修正前", bin.beforeCount + " (" + pctB + ")", outOfSpec ? "#ef4444" : "#3b82f6");
            }
            if (showAfter && bin.afterCount !== undefined) {
              var pctA = h.afterSampleCount > 0 ? ((bin.afterCount / h.afterSampleCount) * 100).toFixed(1) + "%" : "0%";
              addReadoutChip(readoutEl, "修正后", bin.afterCount + " (" + pctA + ")", "#10b981");
            }
          });
          svg.appendChild(hit);
        })(h.bins[bi]);
      }

      // Statistical markers (P05, Mean, P50, P95, LSL, USL)
      function drawMarker(val, label, color, dash, yOff) {
        if (val === undefined || !isFinite(val)) return;
        var mx = mapX(val);
        if (mx < padL || mx > padL + plotW) return;
        svg.appendChild(svgEl("line", { x1: mx.toFixed(1), y1: padT, x2: mx.toFixed(1), y2: padT + plotH, stroke: color, "stroke-width": 1.5, "stroke-dasharray": dash || null }));
        svg.appendChild(svgEl("text", { x: (mx + 3).toFixed(1), y: padT + 12 + (yOff || 0), "font-size": 9.5, fill: color, "font-weight": "bold" }, label));
      }
      if (h.lsl !== undefined) drawMarker(h.lsl, "LSL " + fmtNum(h.lsl, 4), "#dc2626", "5,3", 0);
      if (h.usl !== undefined) drawMarker(h.usl, "USL " + fmtNum(h.usl, 4), "#dc2626", "5,3", 0);
      if (showBefore && h.before) {
        drawMarker(h.before.p05, "P05", "#64748b", "2,3", 14);
        drawMarker(h.before.p50, "P50", "#1e3a8a", "3,2", 26);
        drawMarker(h.before.mean, "均值", "#0284c7", null, 38);
        drawMarker(h.before.p95, "P95", "#64748b", "2,3", 14);
      }
      if (showAfter && h.after) {
        drawMarker(h.after.mean, "修正后均值", "#047857", null, 52);
      }

      clearEl(chartBox);
      chartBox.appendChild(svg);
    }

    if (limitSel) limitSel.addEventListener("change", renderHistogram);
    if (cbBefore) cbBefore.addEventListener("change", renderHistogram);
    if (cbAfter) cbAfter.addEventListener("change", renderHistogram);
    renderHistogram();
  }

  /* ========================== 3. SENSITIVITY TORNADO ========================== */
  function initTornado() {
    var chartBox = document.getElementById("sg-tor-chart");
    var readoutEl = document.getElementById("sg-tor-readout");
    var limitSel = document.getElementById("sg-tor-limit");
    var replayEl = document.getElementById("sg-tor-replay");
    var modeBtns = document.querySelectorAll("[data-tor-mode]");
    if (!chartBox || !data.tornados || data.tornados.length === 0) return;

    var mode = "combined";

    function renderTornado() {
      var idx = limitSel ? Number(limitSel.value) || 0 : 0;
      var t = data.tornados[idx] || data.tornados[0];
      if (!t) return;

      if (replayEl) {
        clearEl(replayEl);
        if (t.topReplayConfirmation) {
          var rc = t.topReplayConfirmation;
          var badge = document.createElement("span");
          badge.className = "sg-badge " + (rc.confirmed ? "sg-badge-pass" : "sg-badge-warn");
          badge.textContent =
            "Top-1 Replay (" +
            rc.ref +
            "): " +
            (rc.confirmed ? "CONFIRMED" : "UNCONFIRMED") +
            " [" +
            rc.observedDirection +
            (rc.metricDelta !== undefined ? ", delta=" + fmtNum(rc.metricDelta, 4) : "") +
            "]";
          replayEl.appendChild(badge);
        }
      }

      var items = t.items || [];
      if (items.length === 0) {
        clearEl(chartBox);
        var em = document.createElement("div");
        em.className = "sg-empty";
        em.textContent = "当前限值暂无可排序的灵敏度分析条目。";
        chartBox.appendChild(em);
        return;
      }

      var rowH = 34;
      var padL = 175;
      var padR = 95;
      var padT = 26;
      var padB = 34;
      var W = 880;
      var H = padT + items.length * rowH + padB;
      var plotW = W - padL - padR;
      var zeroX = padL + plotW / 2;
      var halfW = plotW / 2;

      var svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": t.limitId + " sensitivity tornado chart" });
      svg.appendChild(svgEl("rect", { x: padL, y: padT, width: plotW, height: items.length * rowH, fill: "#ffffff", stroke: "#cbd5e1", "stroke-width": 1 }));

      var ticks = [-1, -0.5, 0, 0.5, 1];
      for (var ti = 0; ti < ticks.length; ti++) {
        var tx = zeroX + ticks[ti] * halfW;
        svg.appendChild(svgEl("line", { x1: tx.toFixed(1), y1: padT, x2: tx.toFixed(1), y2: padT + items.length * rowH, stroke: ticks[ti] === 0 ? "#475569" : "#e2e8f0", "stroke-width": ticks[ti] === 0 ? 1.4 : 1 }));
        svg.appendChild(svgEl("text", { x: tx.toFixed(1), y: padT + items.length * rowH + 16, "text-anchor": "middle", "font-size": 10, fill: "#475569" }, (ticks[ti] > 0 ? "+" : "") + ticks[ti].toFixed(1)));
      }

      var modeTitle =
        mode === "spearman"
          ? "Spearman ρ 相关性 (-1 .. +1)"
          : mode === "oat"
            ? "带符号归一化 OAT 占比 (-1 .. +1)"
            : "带符号综合灵敏度评分 (-1 .. +1)";
      svg.appendChild(svgEl("text", { x: zeroX, y: 15, "text-anchor": "middle", "font-size": 11, fill: "#334155", "font-weight": "bold" }, modeTitle));

      for (var i = 0; i < items.length; i++) {
        (function (item, rowIdx) {
          var cy = padT + rowIdx * rowH + rowH / 2;
          var val =
            mode === "spearman"
              ? item.spearmanAvailable && item.spearmanRho !== undefined
                ? item.spearmanRho
                : 0
              : mode === "oat"
                ? item.oatAvailable && item.signedOatShare !== undefined
                  ? item.signedOatShare
                  : 0
                : item.signedCombined;
          var clamped = Math.max(-1, Math.min(1, val || 0));
          var barW = Math.abs(clamped) * halfW;
          var bx = clamped >= 0 ? zeroX : zeroX - barW;
          var dirSym = item.direction === "positive" ? "+" : item.direction === "negative" ? "-" : "0";
          var barColor = clamped > 0 ? "#0284c7" : clamped < 0 ? "#ea580c" : "#94a3b8";

          var rankTag = item.rank !== undefined ? "#" + item.rank + " " : "- ";
          svg.appendChild(svgEl("text", { x: padL - 10, y: cy - 2, "text-anchor": "end", "font-size": 11.5, fill: "#0f172a", "font-weight": "bold" }, rankTag + item.ref + " (" + dirSym + ")"));
          var netTxt = item.nets && item.nets.length ? item.nets.slice(0, 3).join(", ") : "(无关联网络)";
          svg.appendChild(svgEl("text", { x: padL - 10, y: cy + 11, "text-anchor": "end", "font-size": 9.5, fill: "#64748b" }, netTxt));

          svg.appendChild(svgEl("rect", { x: bx.toFixed(1), y: (cy - 9).toFixed(1), width: Math.max(1.5, barW).toFixed(1), height: 18, rx: 3, fill: barColor, opacity: "0.86" }));
          svg.appendChild(svgEl("text", { x: padL + plotW + 8, y: cy + 4, "text-anchor": "start", "font-size": 10.5, fill: "#334155" }, (clamped > 0 ? "+" : "") + clamped.toFixed(3)));

          var hit = svgEl("rect", { x: 0, y: padT + rowIdx * rowH, width: W, height: rowH, fill: "transparent", style: "cursor: pointer;" });
          hit.addEventListener("mouseenter", function () {
            if (!readoutEl) return;
            clearEl(readoutEl);
            addReadoutChip(readoutEl, "器件", item.ref + " [" + dirSym + "]", barColor);
            addReadoutChip(readoutEl, "关联网络", (item.nets || []).join(", ") || "无", null);
            addReadoutChip(readoutEl, "综合评分", fmtNum(item.combinedScore, 4), null);
            addReadoutChip(readoutEl, "Spearman ρ", item.spearmanAvailable ? fmtNum(item.spearmanRho, 4) : "n/a", null);
            addReadoutChip(readoutEl, "OAT Δ", item.oatAvailable ? fmtNum(item.oatDelta, 4) : "n/a", null);
          });
          svg.appendChild(hit);
        })(items[i], i);
      }

      clearEl(chartBox);
      chartBox.appendChild(svg);
    }

    if (limitSel) limitSel.addEventListener("change", renderTornado);
    for (var mi = 0; mi < modeBtns.length; mi++) {
      (function (btn) {
        btn.addEventListener("click", function () {
          mode = btn.getAttribute("data-tor-mode") || "combined";
          for (var j = 0; j < modeBtns.length; j++) {
            modeBtns[j].classList.toggle("sg-btn-active", modeBtns[j] === btn);
          }
          renderTornado();
        });
      })(modeBtns[mi]);
    }
    renderTornado();
  }

  /* ========================== 4. DIAGNOSTICS & CIR MANIFEST ========================== */
  function initDiagnostics() {
    var btns = document.querySelectorAll("[data-diag-filter]");
    var rows = document.querySelectorAll("tr[data-diag-severity]");
    if (!btns.length || !rows.length) return;
    for (var i = 0; i < btns.length; i++) {
      (function (btn) {
        btn.addEventListener("click", function () {
          var sev = btn.getAttribute("data-diag-filter") || "all";
          for (var j = 0; j < btns.length; j++) {
            btns[j].classList.toggle("sg-btn-active", btns[j] === btn);
          }
          for (var r = 0; r < rows.length; r++) {
            var rowSev = rows[r].getAttribute("data-diag-severity");
            rows[r].style.display = sev === "all" || rowSev === sev ? "" : "none";
          }
        });
      })(btns[i]);
    }
  }

  function initNetlistViewer() {
    var sel = document.getElementById("sg-cir-select");
    var codeEl = document.getElementById("sg-cir-code");
    var copyBtn = document.getElementById("sg-cir-copy");
    var dlBtn = document.getElementById("sg-cir-download");
    var statusEl = document.getElementById("sg-cir-status");

    var list = (data.netlists || []).slice();
    if (data.comparison && Array.isArray(data.comparison.afterNetlists)) {
      for (var i = 0; i < data.comparison.afterNetlists.length; i++) {
        list.push(data.comparison.afterNetlists[i]);
      }
    }
    if (!sel || !codeEl || list.length === 0) return;

    function currentEntry() {
      var idx = Number(sel.value) || 0;
      return list[idx] || list[0];
    }

    function updateViewer() {
      var entry = currentEntry();
      codeEl.textContent = entry ? entry.content : "";
      if (statusEl) statusEl.textContent = "";
    }

    sel.addEventListener("change", updateViewer);

    if (copyBtn) {
      copyBtn.addEventListener("click", function () {
        var entry = currentEntry();
        if (!entry) return;
        var text = entry.content;
        var done = function (ok) {
          if (statusEl) statusEl.textContent = ok ? "已复制 .cir 至剪贴板" : "复制失败";
        };
        if (typeof navigator !== "undefined" && navigator && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); });
        } else {
          try {
            var ta = document.createElement("textarea");
            ta.value = text;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            var copied = document.execCommand && document.execCommand("copy");
            document.body.removeChild(ta);
            done(!!copied);
          } catch (_e) {
            done(false);
          }
        }
      });
    }

    if (dlBtn) {
      dlBtn.addEventListener("click", function () {
        var entry = currentEntry();
        if (!entry) return;
        var fname = (entry.caseId || "netlist").replace(/[^A-Za-z0-9_.-]+/g, "_") + ".cir";
        var blob = new Blob([entry.content], { type: "text/plain;charset=utf-8" });
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        a.download = fname;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
        if (statusEl) statusEl.textContent = "已下载 " + fname;
      });
    }

    updateViewer();
  }

  /* ========================== 5. JOINT ANALYSIS WORKBENCH ========================== */
  function fmtSigned(v, digits) {
    if (typeof v !== "number" || !isFinite(v)) return "n/a";
    if (v === 0) return "0";
    return (v > 0 ? "+" : "") + fmtNum(v, digits === undefined ? 3 : digits);
  }

  function clamp01(v) {
    if (typeof v !== "number" || !isFinite(v)) return 0;
    return Math.max(0, Math.min(1, v));
  }

  function hexToRgb(hex) {
    var clean = hex.replace("#", "");
    var n = parseInt(clean, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function lerpHex(hexA, hexB, t) {
    var f = clamp01(t);
    var a = hexToRgb(hexA);
    var b = hexToRgb(hexB);
    var r = Math.round(a[0] + (b[0] - a[0]) * f);
    var g = Math.round(a[1] + (b[1] - a[1]) * f);
    var bl = Math.round(a[2] + (b[2] - a[2]) * f);
    return "#" + ((1 << 24) | (r << 16) | (g << 8) | bl).toString(16).slice(1);
  }

  function contrastInk(hex) {
    var rgb = hexToRgb(hex);
    var lum = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
    return lum < 145 ? "#ffffff" : "#0f172a";
  }

  function jointCellColor(status, margin, negMax, posMax, mode) {
    if (mode === "status") {
      if (status === "pass") return { fill: "#10b981", ink: "#ffffff" };
      if (status === "fail") return { fill: "#dc2626", ink: "#ffffff" };
      return { fill: "#cbd5e1", ink: "#334155" };
    }
    if (status === "unknown" || typeof margin !== "number" || !isFinite(margin)) {
      return { fill: "#cbd5e1", ink: "#334155" };
    }
    if (margin < 0) {
      var tn = clamp01(Math.abs(margin) / (negMax > 0 ? negMax : 1));
      var fn =
        tn <= 0.12
          ? lerpHex("#fde047", "#fca5a5", tn / 0.12)
          : lerpHex("#fca5a5", "#b91c1c", (tn - 0.12) / 0.88);
      return { fill: fn, ink: contrastInk(fn) };
    }
    if (margin === 0) {
      var fz = status === "fail" ? "#fca5a5" : "#fef08a";
      return { fill: fz, ink: contrastInk(fz) };
    }
    var tp = clamp01(margin / (posMax > 0 ? posMax : 1));
    var fp =
      tp <= 0.12
        ? lerpHex("#fef08a", "#bbf7d0", tp / 0.12)
        : lerpHex("#bbf7d0", "#047857", (tp - 0.12) / 0.88);
    return { fill: fp, ink: contrastInk(fp) };
  }

  function mapContinuousAxisPos(values, target, origin, span, reverse) {
    var n = values ? values.length : 0;
    if (n === 0 || typeof target !== "number" || !isFinite(target)) return null;
    var cellSize = span / n;
    function centerAt(idx) {
      return reverse ? origin + (n - 1 - idx + 0.5) * cellSize : origin + (idx + 0.5) * cellSize;
    }
    if (n === 1) {
      var tol = Math.max(1e-9, Math.abs(values[0]) * 1e-6);
      return Math.abs(target - values[0]) <= tol ? centerAt(0) : null;
    }
    for (var i = 0; i < n - 1; i++) {
      var a = values[i];
      var b = values[i + 1];
      if (!isFinite(a) || !isFinite(b)) continue;
      var lo = Math.min(a, b);
      var hi = Math.max(a, b);
      var eps = Math.max(1e-12, (hi - lo) * 1e-6);
      if (target >= lo - eps && target <= hi + eps) {
        var frac = b === a ? 0 : clamp01((target - a) / (b - a));
        var c0 = centerAt(i);
        var c1 = centerAt(i + 1);
        return c0 + frac * (c1 - c0);
      }
    }
    return null;
  }

  function appendBadge(container, cls, text) {
    var span = document.createElement("span");
    span.className = "sg-badge " + cls;
    span.textContent = text;
    container.appendChild(span);
  }

  function initJointHeatmaps(heatmaps) {
    var chartBox = document.getElementById("sg-joint-hm-chart");
    var readoutEl = document.getElementById("sg-joint-hm-readout");
    var metaEl = document.getElementById("sg-joint-hm-meta");
    var hmSel = document.getElementById("sg-joint-hm-select");
    var modeBtns = document.querySelectorAll("[data-joint-hm-mode]");
    if (!chartBox || !heatmaps || heatmaps.length === 0) return;

    var mode = "margin";
    var pinnedKey = null;

    function updateMeta(hm) {
      if (!metaEl) return;
      clearEl(metaEl);
      appendBadge(metaEl, "sg-badge-pass", "安全占比 " + (hm.safeRatio * 100).toFixed(1) + "% (" + hm.passCount + "/" + hm.totalCells + ")");
      appendBadge(metaEl, hm.failCount > 0 ? "sg-badge-fail" : "sg-badge-neutral", "失效占比 " + (hm.failRatio * 100).toFixed(1) + "% (" + hm.failCount + ")");
      if (hm.worstCell) {
        var wc = hm.worstCell;
        var wcUnit = wc.unit || hm.unit;
        appendBadge(
          metaEl,
          "sg-badge-warn",
          "最差格点 (" + fmtNum(wc.x, 3) + ", " + fmtNum(wc.y, 3) + ") 裕度=" + fmtSigned(wc.worstMargin, 3) + (wcUnit ? " " + wcUnit : "")
        );
      }
      appendBadge(metaEl, "sg-badge-info", "背景: " + hm.backgroundMode);
      if (hm.fixedConditions) {
        var fKeys = Object.keys(hm.fixedConditions);
        for (var fi = 0; fi < fKeys.length; fi++) {
          var fk = fKeys[fi];
          appendBadge(metaEl, "sg-badge-neutral", fk + "=" + String(hm.fixedConditions[fk]));
        }
      }
    }

    function showCellReadout(hm, cell, isPinned) {
      if (!readoutEl) return;
      clearEl(readoutEl);
      if (isPinned) {
        addReadoutChip(readoutEl, "格点", "已固定 (再次点击取消)", "#0284c7");
      }
      var xUnit = hm.xAxis && hm.xAxis.unit ? " " + hm.xAxis.unit : "";
      var yUnit = hm.yAxis && hm.yAxis.unit ? " " + hm.yAxis.unit : "";
      var mUnit = cell.unit ? " " + cell.unit : hm.unit ? " " + hm.unit : "";
      addReadoutChip(readoutEl, hm.xAxis.label, fmtNum(cell.x, 4) + xUnit, null);
      addReadoutChip(readoutEl, hm.yAxis.label, fmtNum(cell.y, 4) + yUnit, null);
      var stColor = cell.status === "pass" ? "#10b981" : cell.status === "fail" ? "#ef4444" : "#94a3b8";
      addReadoutChip(readoutEl, "Status", String(cell.status || "unknown").toUpperCase(), stColor);
      if (typeof cell.measuredValue === "number" && isFinite(cell.measuredValue)) {
        addReadoutChip(readoutEl, "Measured", fmtNum(cell.measuredValue, 4) + mUnit, null);
      }
      addReadoutChip(readoutEl, "Worst Margin", fmtSigned(cell.worstMargin, 4) + mUnit, stColor);
      addReadoutChip(readoutEl, "Limiting Spec", cell.worstLimitId || hm.limitId || "n/a", null);
      addReadoutChip(readoutEl, "Case ID", cell.caseId || "n/a", null);
    }

    function renderHeatmap() {
      var idx = hmSel ? Number(hmSel.value) || 0 : 0;
      var hm = heatmaps[idx] || heatmaps[0];
      if (!hm) return;
      updateMeta(hm);

      var xVals = hm.xAxis && hm.xAxis.values ? hm.xAxis.values : [];
      var yVals = hm.yAxis && hm.yAxis.values ? hm.yAxis.values : [];
      var cols = xVals.length;
      var rows = yVals.length;
      if (cols === 0 || rows === 0 || !hm.cells || hm.cells.length === 0) {
        clearEl(chartBox);
        var em = document.createElement("div");
        em.className = "sg-empty";
        em.textContent = "暂无二维热力图评估格点。";
        chartBox.appendChild(em);
        return;
      }

      var negMax = typeof hm.minMargin === "number" && hm.minMargin < 0 ? Math.abs(hm.minMargin) : 0;
      var posMax = typeof hm.maxMargin === "number" && hm.maxMargin > 0 ? hm.maxMargin : 0;
      for (var ci = 0; ci < hm.cells.length; ci++) {
        var m = hm.cells[ci].worstMargin;
        if (typeof m === "number" && isFinite(m)) {
          if (m < 0 && Math.abs(m) > negMax) negMax = Math.abs(m);
          if (m > 0 && m > posMax) posMax = m;
        }
      }

      var W = 880;
      var padL = 96;
      var padR = 128;
      var padT = 38;
      var padB = 62;
      var plotW = W - padL - padR;
      var plotH = Math.max(240, Math.min(420, rows * 44));
      var H = padT + plotH + padB;
      var cellW = plotW / cols;
      var cellH = plotH / rows;
      var showCellText = cols <= 10 && rows <= 10;
      var cellFontSize = cols > 7 || rows > 8 ? 9 : 10.5;
      var strokeW = cols > 12 || rows > 12 ? 0.5 : 1;

      var titleText = (hm.title || hm.id) + (hm.limitId ? " · " + hm.limitId : "");
      var svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": titleText + " 2D heatmap" });
      svg.appendChild(svgEl("text", { x: padL, y: 22, "font-size": 12, "font-weight": "bold", fill: "#0f172a" }, titleText));
      svg.appendChild(svgEl("rect", { x: padL, y: padT, width: plotW, height: plotH, fill: "#f8fafc", stroke: "#cbd5e1", "stroke-width": 1 }));

      var worstCell = hm.worstCell || null;
      if (!worstCell) {
        for (var wi = 0; wi < hm.cells.length; wi++) {
          var cand = hm.cells[wi];
          if (typeof cand.worstMargin === "number" && isFinite(cand.worstMargin)) {
            if (!worstCell || cand.worstMargin < worstCell.worstMargin) worstCell = cand;
          }
        }
      }

      var nomPosX = hm.nominalMarker ? mapContinuousAxisPos(xVals, hm.nominalMarker.x, padL, plotW, false) : null;
      var nomPosY = hm.nominalMarker ? mapContinuousAxisPos(yVals, hm.nominalMarker.y, padT, plotH, true) : null;

      for (var i = 0; i < hm.cells.length; i++) {
        var c = hm.cells[i];
        if (c.xi < 0 || c.xi >= cols || c.yi < 0 || c.yi >= rows) continue;
        var rx = padL + c.xi * cellW;
        var ry = padT + (rows - 1 - c.yi) * cellH;
        var col = jointCellColor(c.status, c.worstMargin, negMax, posMax, mode);
        svg.appendChild(svgEl("rect", { x: rx.toFixed(1), y: ry.toFixed(1), width: cellW.toFixed(1), height: cellH.toFixed(1), fill: col.fill, stroke: "#ffffff", "stroke-width": strokeW }));
        if (showCellText) {
          var lbl =
            mode === "status"
              ? c.status === "pass"
                ? "PASS"
                : c.status === "fail"
                  ? "FAIL"
                  : "?"
              : c.status === "unknown" || typeof c.worstMargin !== "number" || !isFinite(c.worstMargin)
                ? "?"
                : fmtSigned(c.worstMargin, 3);
          var cellCx = rx + cellW / 2;
          var cellTextY = ry + cellH / 2 + 3.5;
          if (
            nomPosX !== null &&
            nomPosY !== null &&
            Math.abs(nomPosX - cellCx) < 26 &&
            Math.abs(nomPosY - (ry + cellH / 2)) < 11
          ) {
            cellTextY = cellH >= 36 ? ry + cellH - 6 : ry + cellH / 2 + 12;
          }
          svg.appendChild(svgEl("text", { x: cellCx.toFixed(1), y: cellTextY.toFixed(1), "text-anchor": "middle", "font-size": cellFontSize, "font-weight": "600", fill: col.ink }, lbl));
        }
      }

      if (worstCell && worstCell.xi >= 0 && worstCell.xi < cols && worstCell.yi >= 0 && worstCell.yi < rows) {
        var wx = padL + worstCell.xi * cellW;
        var wy = padT + (rows - 1 - worstCell.yi) * cellH;
        svg.appendChild(svgEl("rect", { x: (wx + 1.2).toFixed(1), y: (wy + 1.2).toFixed(1), width: Math.max(1, cellW - 2.4).toFixed(1), height: Math.max(1, cellH - 2.4).toFixed(1), fill: "none", stroke: "#0f172a", "stroke-width": 2.4 }));
        svg.appendChild(svgEl("rect", { x: (wx + 3.2).toFixed(1), y: (wy + 3.2).toFixed(1), width: Math.max(1, cellW - 6.4).toFixed(1), height: Math.max(1, cellH - 6.4).toFixed(1), fill: "none", stroke: "#ffffff", "stroke-width": 1, "stroke-dasharray": "3,2" }));
      }

      if (nomPosX !== null && nomPosY !== null) {
        var r = 6.5;
        var dPts = nomPosX.toFixed(1) + "," + (nomPosY - r).toFixed(1) + " " + (nomPosX + r).toFixed(1) + "," + nomPosY.toFixed(1) + " " + nomPosX.toFixed(1) + "," + (nomPosY + r).toFixed(1) + " " + (nomPosX - r).toFixed(1) + "," + nomPosY.toFixed(1);
        svg.appendChild(svgEl("polygon", { points: dPts, fill: "#0284c7", stroke: "#ffffff", "stroke-width": 1.8 }));
        svg.appendChild(svgEl("circle", { cx: nomPosX.toFixed(1), cy: nomPosY.toFixed(1), r: 1.8, fill: "#ffffff" }));
      }

      var xStep = cols > 12 ? Math.ceil(cols / 10) : 1;
      for (var xi = 0; xi < cols; xi += xStep) {
        var cx = padL + (xi + 0.5) * cellW;
        svg.appendChild(svgEl("line", { x1: cx.toFixed(1), y1: padT + plotH, x2: cx.toFixed(1), y2: padT + plotH + 4, stroke: "#64748b", "stroke-width": 1 }));
        svg.appendChild(svgEl("text", { x: cx.toFixed(1), y: padT + plotH + 18, "text-anchor": "middle", "font-size": 10, fill: "#475569" }, fmtNum(xVals[xi], 4)));
      }
      var yStep = rows > 12 ? Math.ceil(rows / 10) : 1;
      for (var yi = 0; yi < rows; yi += yStep) {
        var cy = padT + (rows - 1 - yi + 0.5) * cellH;
        svg.appendChild(svgEl("line", { x1: padL - 4, y1: cy.toFixed(1), x2: padL, y2: cy.toFixed(1), stroke: "#64748b", "stroke-width": 1 }));
        svg.appendChild(svgEl("text", { x: padL - 8, y: (cy + 3.5).toFixed(1), "text-anchor": "end", "font-size": 10, fill: "#475569" }, fmtNum(yVals[yi], 4)));
      }

      var xAxisTitle = hm.xAxis.label + (hm.xAxis.unit ? " (" + hm.xAxis.unit + ")" : "");
      var yAxisTitle = hm.yAxis.label + (hm.yAxis.unit ? " (" + hm.yAxis.unit + ")" : "");
      svg.appendChild(svgEl("text", { x: (padL + plotW / 2).toFixed(1), y: H - 12, "text-anchor": "middle", "font-size": 11, "font-weight": "bold", fill: "#334155" }, xAxisTitle));
      svg.appendChild(svgEl("text", { x: 18, y: (padT + plotH / 2).toFixed(1), "text-anchor": "middle", "font-size": 11, "font-weight": "bold", fill: "#334155", transform: "rotate(-90 18 " + (padT + plotH / 2).toFixed(1) + ")" }, yAxisTitle));

      // Legend bar
      var legX = padL + plotW + 22;
      var legW = 16;
      var legBarH = Math.max(120, plotH - 58);
      var legTop = padT + 14;
      var unitSuffix = hm.unit ? " " + hm.unit : "";
      if (mode === "margin") {
        svg.appendChild(svgEl("text", { x: legX, y: padT + 4, "font-size": 10, "font-weight": "bold", fill: "#334155" }, "裕度 Margin"));
        var totalRange = (posMax > 0 ? posMax : 0) + (negMax > 0 ? negMax : 0);
        var effPos = totalRange > 0 ? posMax : 1;
        var effNeg = totalRange > 0 ? negMax : 1;
        var effSpan = effPos + effNeg;
        var bands = 24;
        var bandH = legBarH / bands;
        for (var bi = 0; bi < bands; bi++) {
          var vMid = effPos - ((bi + 0.5) / bands) * effSpan;
          var bCol = jointCellColor(vMid >= 0 ? "pass" : "fail", vMid, effNeg, effPos, "margin").fill;
          svg.appendChild(svgEl("rect", { x: legX, y: (legTop + bi * bandH).toFixed(1), width: legW, height: (bandH + 0.4).toFixed(1), fill: bCol }));
        }
        svg.appendChild(svgEl("rect", { x: legX, y: legTop, width: legW, height: legBarH, fill: "none", stroke: "#94a3b8", "stroke-width": 0.9 }));
        var topLabelY = legTop + 8;
        var botLabelY = legTop + legBarH;
        if (posMax > 0) {
          svg.appendChild(svgEl("text", { x: legX + legW + 6, y: topLabelY, "font-size": 9.5, fill: "#047857", "font-weight": "600" }, "+" + fmtNum(posMax, 3) + unitSuffix));
        }
        if (negMax > 0) {
          svg.appendChild(svgEl("text", { x: legX + legW + 6, y: botLabelY, "font-size": 9.5, fill: "#b91c1c", "font-weight": "600" }, "-" + fmtNum(negMax, 3) + unitSuffix));
        }
        var zeroY = legTop + clamp01(effPos / effSpan) * legBarH;
        var naturalZeroLabelY = zeroY + 3.5;
        var minZeroLabelY = posMax > 0 ? topLabelY + 15 : topLabelY;
        var maxZeroLabelY = negMax > 0 ? botLabelY - 15 : botLabelY;
        var zeroLabelY =
          minZeroLabelY <= maxZeroLabelY
            ? Math.max(minZeroLabelY, Math.min(maxZeroLabelY, naturalZeroLabelY))
            : naturalZeroLabelY;
        var labelShifted = Math.abs(zeroLabelY - naturalZeroLabelY) > 1.5;
        svg.appendChild(svgEl("line", { x1: legX - 4, y1: zeroY.toFixed(1), x2: legX + legW + 4, y2: zeroY.toFixed(1), stroke: "#0f172a", "stroke-width": 2 }));
        if (labelShifted) {
          svg.appendChild(
            svgEl("polyline", {
              points:
                (legX + legW + 4) +
                "," +
                zeroY.toFixed(1) +
                " " +
                (legX + legW + 9) +
                "," +
                zeroY.toFixed(1) +
                " " +
                (legX + legW + 13) +
                "," +
                (zeroLabelY - 3).toFixed(1),
              fill: "none",
              stroke: "#0f172a",
              "stroke-width": 1.2,
            })
          );
          svg.appendChild(svgEl("text", { x: legX + legW + 15, y: zeroLabelY.toFixed(1), "font-size": 9.5, "font-weight": "bold", fill: "#0f172a" }, "0 界限"));
        } else {
          svg.appendChild(svgEl("polygon", { points: (legX + legW + 4) + "," + zeroY.toFixed(1) + " " + (legX + legW + 9) + "," + (zeroY - 3.5).toFixed(1) + " " + (legX + legW + 9) + "," + (zeroY + 3.5).toFixed(1), fill: "#0f172a" }));
          svg.appendChild(svgEl("text", { x: legX + legW + 12, y: zeroLabelY.toFixed(1), "font-size": 9.5, "font-weight": "bold", fill: "#0f172a" }, "0 界限"));
        }
      } else {
        svg.appendChild(svgEl("text", { x: legX, y: padT + 4, "font-size": 10, "font-weight": "bold", fill: "#334155" }, "状态 Status"));
        svg.appendChild(svgEl("rect", { x: legX, y: legTop, width: 12, height: 12, rx: 2, fill: "#10b981" }));
        svg.appendChild(svgEl("text", { x: legX + 18, y: legTop + 10, "font-size": 10, fill: "#334155" }, "Pass (" + hm.passCount + ")"));
        svg.appendChild(svgEl("rect", { x: legX, y: legTop + 20, width: 12, height: 12, rx: 2, fill: "#dc2626" }));
        svg.appendChild(svgEl("text", { x: legX + 18, y: legTop + 30, "font-size": 10, fill: "#334155" }, "Fail (" + hm.failCount + ")"));
        svg.appendChild(svgEl("rect", { x: legX, y: legTop + 40, width: 12, height: 12, rx: 2, fill: "#cbd5e1" }));
        svg.appendChild(svgEl("text", { x: legX + 18, y: legTop + 50, "font-size": 10, fill: "#334155" }, "Unknown (" + hm.unknownCount + ")"));
      }

      var markBaseY = legTop + legBarH + 16;
      svg.appendChild(svgEl("polygon", { points: (legX + 6) + "," + (markBaseY - 5) + " " + (legX + 11) + "," + markBaseY + " " + (legX + 6) + "," + (markBaseY + 5) + " " + (legX + 1) + "," + markBaseY, fill: "#0284c7", stroke: "#ffffff", "stroke-width": 1 }));
      svg.appendChild(svgEl("text", { x: legX + 17, y: markBaseY + 3.5, "font-size": 9.5, fill: "#334155" }, "Nominal"));
      svg.appendChild(svgEl("rect", { x: legX + 1, y: markBaseY + 11, width: 10, height: 10, fill: "none", stroke: "#0f172a", "stroke-width": 2 }));
      svg.appendChild(svgEl("text", { x: legX + 17, y: markBaseY + 20, "font-size": 9.5, fill: "#334155" }, "Worst Cell"));
      if (mode === "margin" && hm.unknownCount > 0) {
        svg.appendChild(svgEl("rect", { x: legX + 1, y: markBaseY + 26, width: 10, height: 10, fill: "#cbd5e1", stroke: "#94a3b8", "stroke-width": 0.7 }));
        svg.appendChild(svgEl("text", { x: legX + 17, y: markBaseY + 35, "font-size": 9.5, fill: "#334155" }, "Unknown"));
      }

      // Hover & pin highlight outlines
      var hoverOutline = svgEl("rect", { x: 0, y: 0, width: cellW.toFixed(1), height: cellH.toFixed(1), fill: "none", stroke: "#0284c7", "stroke-width": 2.4, visibility: "hidden", "pointer-events": "none" });
      var pinOutline = svgEl("rect", { x: 0, y: 0, width: cellW.toFixed(1), height: cellH.toFixed(1), fill: "none", stroke: "#0f172a", "stroke-width": 2.8, "stroke-dasharray": "4,2", visibility: "hidden", "pointer-events": "none" });
      svg.appendChild(hoverOutline);
      svg.appendChild(pinOutline);

      // Per-cell hit targets
      for (var hi = 0; hi < hm.cells.length; hi++) {
        (function (cell) {
          if (cell.xi < 0 || cell.xi >= cols || cell.yi < 0 || cell.yi >= rows) return;
          var hx = padL + cell.xi * cellW;
          var hy = padT + (rows - 1 - cell.yi) * cellH;
          var key = cell.xi + ":" + cell.yi;
          var hit = svgEl("rect", {
            "class": "sg-hm-cell-hit",
            x: hx.toFixed(1),
            y: hy.toFixed(1),
            width: cellW.toFixed(1),
            height: cellH.toFixed(1),
            fill: "transparent",
          });
          hit.addEventListener("mouseenter", function () {
            hoverOutline.setAttribute("x", hx.toFixed(1));
            hoverOutline.setAttribute("y", hy.toFixed(1));
            hoverOutline.setAttribute("visibility", "visible");
            if (!pinnedKey) {
              showCellReadout(hm, cell, false);
            }
          });
          hit.addEventListener("mouseleave", function () {
            hoverOutline.setAttribute("visibility", "hidden");
          });
          hit.addEventListener("click", function () {
            if (pinnedKey === key) {
              pinnedKey = null;
              pinOutline.setAttribute("visibility", "hidden");
              showCellReadout(hm, cell, false);
            } else {
              pinnedKey = key;
              pinOutline.setAttribute("x", hx.toFixed(1));
              pinOutline.setAttribute("y", hy.toFixed(1));
              pinOutline.setAttribute("visibility", "visible");
              showCellReadout(hm, cell, true);
            }
          });
          svg.appendChild(hit);
        })(hm.cells[hi]);
      }

      clearEl(chartBox);
      chartBox.appendChild(svg);
    }

    if (hmSel) {
      hmSel.addEventListener("change", function () {
        pinnedKey = null;
        renderHeatmap();
      });
    }
    for (var mi = 0; mi < modeBtns.length; mi++) {
      (function (btn) {
        btn.addEventListener("click", function () {
          mode = btn.getAttribute("data-joint-hm-mode") || "margin";
          pinnedKey = null;
          for (var j = 0; j < modeBtns.length; j++) {
            modeBtns[j].classList.toggle("sg-btn-active", modeBtns[j] === btn);
          }
          renderHeatmap();
        });
      })(modeBtns[mi]);
    }
    renderHeatmap();
  }

  function initJointBoundaries(boundaries) {
    var chartBox = document.getElementById("sg-joint-cb-chart");
    var readoutEl = document.getElementById("sg-joint-cb-readout");
    var metaEl = document.getElementById("sg-joint-cb-meta");
    var cbSel = document.getElementById("sg-joint-cb-select");
    var cbBands = document.getElementById("sg-joint-cb-bands");
    if (!chartBox || !boundaries || boundaries.length === 0) return;

    function updateMeta(cb) {
      if (!metaEl) return;
      clearEl(metaEl);
      if (cb.mostRestrictiveSliceIndex !== undefined && cb.slices) {
        var mr = null;
        for (var si = 0; si < cb.slices.length; si++) {
          var effSi = cb.slices[si].index !== undefined ? cb.slices[si].index : si;
          if (effSi === cb.mostRestrictiveSliceIndex) {
            mr = cb.slices[si];
            break;
          }
        }
        if (mr) {
          var bTxt =
            typeof mr.midpoint === "number" && isFinite(mr.midpoint)
              ? fmtNum(mr.midpoint, 4) + (cb.searchAxis && cb.searchAxis.unit ? " " + cb.searchAxis.unit : "")
              : String(mr.status || "n/a");
          appendBadge(metaEl, "sg-badge-fail", "最严苛切片: " + mr.conditionLabel + " (" + bTxt + ")");
        }
      }
      if (cb.safeEnvelope && cb.safeEnvelope.summary) {
        appendBadge(metaEl, "sg-badge-pass", "安全包络: " + cb.safeEnvelope.summary);
      }
      appendBadge(metaEl, "sg-badge-info", "背景: " + cb.backgroundMode);
      if (cb.fixedConditions) {
        var fKeys = Object.keys(cb.fixedConditions);
        for (var fi = 0; fi < fKeys.length; fi++) {
          var fk = fKeys[fi];
          appendBadge(metaEl, "sg-badge-neutral", fk + "=" + String(cb.fixedConditions[fk]));
        }
      }
    }

    function renderBoundary() {
      var idx = cbSel ? Number(cbSel.value) || 0 : 0;
      var cb = boundaries[idx] || boundaries[0];
      if (!cb) return;
      updateMeta(cb);

      var slices = cb.slices || [];
      if (slices.length === 0) {
        clearEl(chartBox);
        var em = document.createElement("div");
        em.className = "sg-empty";
        em.textContent = "暂无多条件临界边界切片数据。";
        chartBox.appendChild(em);
        return;
      }

      var showBands = !cbBands || cbBands.checked;
      var dominantDir =
        cb.safeEnvelope && cb.safeEnvelope.direction ? cb.safeEnvelope.direction : "fail-to-pass";
      if (!cb.safeEnvelope || !cb.safeEnvelope.direction) {
        for (var di = 0; di < slices.length; di++) {
          if (slices[di].direction === "pass-to-fail" || slices[di].direction === "fail-to-pass") {
            dominantDir = slices[di].direction;
            break;
          }
        }
      }

      var yMin = cb.searchAxis.min;
      var yMax = cb.searchAxis.max;
      for (var yi = 0; yi < slices.length; yi++) {
        var sl = slices[yi];
        var vals = [sl.lowerBound, sl.upperBound, sl.midpoint, sl.lastPassValue, sl.firstFailValue];
        for (var vi = 0; vi < vals.length; vi++) {
          if (typeof vals[vi] === "number" && isFinite(vals[vi])) {
            if (vals[vi] < yMin) yMin = vals[vi];
            if (vals[vi] > yMax) yMax = vals[vi];
          }
        }
      }
      if (!isFinite(yMin) || !isFinite(yMax) || yMin >= yMax) {
        var base = isFinite(yMin) ? yMin : 0;
        yMin = base - 1;
        yMax = base + 1;
      }

      var W = 880;
      var H = 340;
      var padL = 78;
      var padR = 32;
      var padT = 46;
      var padB = 56;
      var plotW = W - padL - padR;
      var plotH = H - padT - padB;
      var padX = Math.min(48, plotW * 0.06);
      var innerW = Math.max(1, plotW - 2 * padX);

      var cMin = Infinity;
      var cMax = -Infinity;
      var distinct = {};
      var distinctCount = 0;
      var allFinite = true;
      for (var ci = 0; ci < slices.length; ci++) {
        var cv = slices[ci].conditionValue;
        if (typeof cv !== "number" || !isFinite(cv)) {
          allFinite = false;
          break;
        }
        if (cv < cMin) cMin = cv;
        if (cv > cMax) cMax = cv;
        var ck = String(cv);
        if (!distinct[ck]) {
          distinct[ck] = true;
          distinctCount++;
        }
      }
      var useNumericX = allFinite && slices.length >= 2 && cMax > cMin && distinctCount === slices.length;

      function mapX(sIdx, val) {
        if (slices.length === 1) return padL + plotW / 2;
        if (useNumericX) return padL + padX + ((val - cMin) / (cMax - cMin)) * innerW;
        return padL + padX + (sIdx / (slices.length - 1)) * innerW;
      }
      function mapY(y) {
        return padT + plotH - ((y - yMin) / (yMax - yMin)) * plotH;
      }

      var plotted = [];
      for (var pi = 0; pi < slices.length; pi++) {
        var s = slices[pi];
        var dir = s.direction || dominantDir;
        var sx = mapX(pi, s.conditionValue);
        var hasBounds =
          typeof s.lowerBound === "number" &&
          isFinite(s.lowerBound) &&
          typeof s.upperBound === "number" &&
          isFinite(s.upperBound);
        var yCurve = null;
        if (typeof s.midpoint === "number" && isFinite(s.midpoint)) {
          yCurve = s.midpoint;
        } else if (hasBounds) {
          yCurve = 0.5 * (s.lowerBound + s.upperBound);
        }
        var yBound = yCurve;
        if (yBound === null) {
          if (s.status === "always-pass") yBound = dir === "fail-to-pass" ? yMin : yMax;
          else if (s.status === "always-fail") yBound = dir === "fail-to-pass" ? yMax : yMin;
        }
        plotted.push({
          arrayIdx: pi,
          slice: s,
          sx: sx,
          yBoundary: yBound,
          yCurve: yCurve,
          direction: dir,
          hasBounds: hasBounds,
        });
      }
      plotted.sort(function (a, b) {
        return a.sx - b.sx;
      });

      var titleText = (cb.title || cb.id) + (cb.limitId ? " · " + cb.limitId : "");
      var svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": titleText + " conditional boundary curve" });
      svg.appendChild(svgEl("text", { x: padL, y: 18, "font-size": 12, "font-weight": "bold", fill: "#0f172a" }, titleText));
      svg.appendChild(svgEl("rect", { x: padL, y: padT, width: plotW, height: plotH, fill: "#ffffff", stroke: "#cbd5e1", "stroke-width": 1 }));

      // Dedicated legend row below title
      svg.appendChild(svgEl("rect", { x: padL, y: 28, width: 10, height: 10, rx: 2, fill: "#10b981", opacity: "0.35", stroke: "#059669", "stroke-width": 0.8 }));
      svg.appendChild(svgEl("text", { x: padL + 14, y: 36.5, "font-size": 9.5, fill: "#334155" }, "安全区 Safe"));
      svg.appendChild(svgEl("rect", { x: padL + 84, y: 28, width: 10, height: 10, rx: 2, fill: "#ef4444", opacity: "0.32", stroke: "#dc2626", "stroke-width": 0.8 }));
      svg.appendChild(svgEl("text", { x: padL + 98, y: 36.5, "font-size": 9.5, fill: "#334155" }, "失效区 Fail"));
      svg.appendChild(svgEl("rect", { x: padL + 168, y: 28, width: 10, height: 10, rx: 2, fill: "#0284c7", opacity: "0.28", stroke: "#0284c7", "stroke-width": 0.8 }));
      svg.appendChild(svgEl("text", { x: padL + 182, y: 36.5, "font-size": 9.5, fill: "#334155" }, "收敛误差带"));
      svg.appendChild(svgEl("circle", { cx: padL + 248, cy: 33, r: 3.5, fill: "#0284c7" }));
      svg.appendChild(svgEl("text", { x: padL + 255, y: 36.5, "font-size": 9.5, fill: "#334155" }, "已收敛"));
      svg.appendChild(svgEl("circle", { cx: padL + 300, cy: 33, r: 3.5, fill: "#ffffff", stroke: "#d97706", "stroke-width": 1.6 }));
      svg.appendChild(svgEl("text", { x: padL + 308, y: 36.5, "font-size": 9.5, fill: "#334155" }, "端点/未收敛"));
      svg.appendChild(svgEl("circle", { cx: padL + 378, cy: 33, r: 5, fill: "none", stroke: "#dc2626", "stroke-width": 1.6, "stroke-dasharray": "2.5,1.5" }));
      svg.appendChild(svgEl("text", { x: padL + 388, y: 36.5, "font-size": 9.5, fill: "#b91c1c" }, "最严苛切片"));

      function pushTrap(x0, y0, x1, y1, dir) {
        var py0 = mapY(y0);
        var py1 = mapY(y1);
        var topPts = x0.toFixed(1) + "," + padT + " " + x1.toFixed(1) + "," + padT + " " + x1.toFixed(1) + "," + py1.toFixed(1) + " " + x0.toFixed(1) + "," + py0.toFixed(1);
        var botPts = x0.toFixed(1) + "," + py0.toFixed(1) + " " + x1.toFixed(1) + "," + py1.toFixed(1) + " " + x1.toFixed(1) + "," + (padT + plotH) + " " + x0.toFixed(1) + "," + (padT + plotH);
        if (dir === "fail-to-pass") {
          svg.appendChild(svgEl("polygon", { points: topPts, fill: "#10b981", opacity: "0.16" }));
          svg.appendChild(svgEl("polygon", { points: botPts, fill: "#ef4444", opacity: "0.15" }));
        } else {
          svg.appendChild(svgEl("polygon", { points: topPts, fill: "#ef4444", opacity: "0.15" }));
          svg.appendChild(svgEl("polygon", { points: botPts, fill: "#10b981", opacity: "0.16" }));
        }
      }

      if (plotted.length === 1 && plotted[0].yBoundary !== null) {
        pushTrap(padL + padX, plotted[0].yBoundary, padL + plotW - padX, plotted[0].yBoundary, plotted[0].direction);
      } else {
        for (var ti = 0; ti < plotted.length - 1; ti++) {
          var a = plotted[ti];
          var b = plotted[ti + 1];
          if (a.yBoundary === null || b.yBoundary === null) continue;
          if (a.direction === b.direction) {
            pushTrap(a.sx, a.yBoundary, b.sx, b.yBoundary, a.direction);
          } else {
            var xm = 0.5 * (a.sx + b.sx);
            pushTrap(a.sx, a.yBoundary, xm, a.yBoundary, a.direction);
            pushTrap(xm, b.yBoundary, b.sx, b.yBoundary, b.direction);
          }
        }
      }

      // Y ticks
      var yTicks = niceTicks(yMin, yMax, 5);
      for (var yti = 0; yti < yTicks.length; yti++) {
        var gy = mapY(yTicks[yti]);
        svg.appendChild(svgEl("line", { x1: padL, y1: gy.toFixed(1), x2: padL + plotW, y2: gy.toFixed(1), stroke: "#e2e8f0", "stroke-width": 1 }));
        svg.appendChild(svgEl("text", { x: padL - 8, y: (gy + 3.5).toFixed(1), "text-anchor": "end", "font-size": 10.5, fill: "#475569" }, fmtNum(yTicks[yti], 4)));
      }

      // X slice guides & labels
      function isMrPlotted(item) {
        if (cb.mostRestrictiveSliceIndex === undefined) return false;
        var effIdx = item.slice.index !== undefined ? item.slice.index : item.arrayIdx;
        return effIdx === cb.mostRestrictiveSliceIndex;
      }
      var xLblStep = plotted.length > 10 ? Math.ceil(plotted.length / 8) : 1;
      for (var xi = 0; xi < plotted.length; xi++) {
        var px = plotted[xi].sx;
        var isMrLbl = isMrPlotted(plotted[xi]);
        svg.appendChild(svgEl("line", { x1: px.toFixed(1), y1: padT, x2: px.toFixed(1), y2: padT + plotH, stroke: "#e2e8f0", "stroke-width": 1, "stroke-dasharray": "2,3" }));
        if (xi % xLblStep === 0 || xi === plotted.length - 1 || isMrLbl) {
          svg.appendChild(svgEl("text", { x: px.toFixed(1), y: padT + plotH + 18, "text-anchor": "middle", "font-size": 10, fill: "#475569" }, plotted[xi].slice.conditionLabel));
        }
      }

      // Safe envelope dashed reference lines
      if (cb.safeEnvelope) {
        var uSuffix = cb.searchAxis && cb.searchAxis.unit ? " " + cb.searchAxis.unit : "";
        if (typeof cb.safeEnvelope.guaranteedSafeMin === "number" && isFinite(cb.safeEnvelope.guaranteedSafeMin)) {
          var gminY = mapY(cb.safeEnvelope.guaranteedSafeMin);
          if (gminY >= padT && gminY <= padT + plotH) {
            svg.appendChild(svgEl("line", { x1: padL, y1: gminY.toFixed(1), x2: padL + plotW, y2: gminY.toFixed(1), stroke: "#059669", "stroke-width": 1.3, "stroke-dasharray": "5,4" }));
            svg.appendChild(svgEl("text", { x: padL + plotW - 4, y: (gminY - 4).toFixed(1), "text-anchor": "end", "font-size": 9.5, "font-weight": "bold", fill: "#047857" }, "安全下限 ≥ " + fmtNum(cb.safeEnvelope.guaranteedSafeMin, 4) + uSuffix));
          }
        }
        if (typeof cb.safeEnvelope.guaranteedSafeMax === "number" && isFinite(cb.safeEnvelope.guaranteedSafeMax)) {
          var gmaxY = mapY(cb.safeEnvelope.guaranteedSafeMax);
          if (gmaxY >= padT && gmaxY <= padT + plotH) {
            svg.appendChild(svgEl("line", { x1: padL, y1: gmaxY.toFixed(1), x2: padL + plotW, y2: gmaxY.toFixed(1), stroke: "#059669", "stroke-width": 1.3, "stroke-dasharray": "5,4" }));
            svg.appendChild(svgEl("text", { x: padL + plotW - 4, y: (gmaxY + 11).toFixed(1), "text-anchor": "end", "font-size": 9.5, "font-weight": "bold", fill: "#047857" }, "安全上限 ≤ " + fmtNum(cb.safeEnvelope.guaranteedSafeMax, 4) + uSuffix));
          }
        }
      }

      // Convergence interval band
      if (showBands) {
        var bandRun = [];
        var flushBand = function () {
          if (bandRun.length === 1) {
            var p1 = bandRun[0];
            var yT = mapY(p1.slice.upperBound);
            var yB = mapY(p1.slice.lowerBound);
            svg.appendChild(svgEl("rect", { x: (p1.sx - 8).toFixed(1), y: yT.toFixed(1), width: 16, height: Math.max(2, yB - yT).toFixed(1), fill: "#0284c7", opacity: "0.24", stroke: "#0284c7", "stroke-width": 0.7, "stroke-opacity": "0.45" }));
          } else if (bandRun.length >= 2) {
            var tPts = [];
            var bPts = [];
            for (var bi = 0; bi < bandRun.length; bi++) {
              tPts.push(bandRun[bi].sx.toFixed(1) + "," + mapY(bandRun[bi].slice.upperBound).toFixed(1));
              bPts.push(bandRun[bi].sx.toFixed(1) + "," + mapY(bandRun[bi].slice.lowerBound).toFixed(1));
            }
            bPts.reverse();
            svg.appendChild(svgEl("polygon", { points: tPts.concat(bPts).join(" "), fill: "#0284c7", opacity: "0.24", stroke: "#0284c7", "stroke-width": 0.7, "stroke-opacity": "0.45" }));
          }
          bandRun = [];
        };
        for (var bri = 0; bri < plotted.length; bri++) {
          if (plotted[bri].hasBounds) bandRun.push(plotted[bri]);
          else flushBand();
        }
        flushBand();
      }

      // Midpoint polyline
      var lineRun = [];
      var flushLine = function () {
        if (lineRun.length >= 2) {
          svg.appendChild(svgEl("polyline", { fill: "none", stroke: "#0f172a", "stroke-width": 2.2, points: lineRun.join(" ") }));
        }
        lineRun = [];
      };
      for (var li = 0; li < plotted.length; li++) {
        if (plotted[li].yCurve !== null) {
          lineRun.push(plotted[li].sx.toFixed(1) + "," + mapY(plotted[li].yCurve).toFixed(1));
        } else {
          flushLine();
        }
      }
      flushLine();

      // Whiskers & markers
      for (var mi = 0; mi < plotted.length; mi++) {
        var pm = plotted[mi];
        var sm = pm.slice;
        var hasPass = typeof sm.lastPassValue === "number" && isFinite(sm.lastPassValue);
        var hasFail = typeof sm.firstFailValue === "number" && isFinite(sm.firstFailValue);
        if (hasPass && hasFail) {
          var pyPass = mapY(sm.lastPassValue);
          var pyFail = mapY(sm.firstFailValue);
          svg.appendChild(svgEl("line", { x1: pm.sx.toFixed(1), y1: pyPass.toFixed(1), x2: pm.sx.toFixed(1), y2: pyFail.toFixed(1), stroke: "#334155", "stroke-width": 1.4 }));
          svg.appendChild(svgEl("line", { x1: (pm.sx - 5).toFixed(1), y1: pyPass.toFixed(1), x2: (pm.sx + 5).toFixed(1), y2: pyPass.toFixed(1), stroke: "#059669", "stroke-width": 2 }));
          svg.appendChild(svgEl("line", { x1: (pm.sx - 5).toFixed(1), y1: pyFail.toFixed(1), x2: (pm.sx + 5).toFixed(1), y2: pyFail.toFixed(1), stroke: "#dc2626", "stroke-width": 2 }));
        } else if (pm.hasBounds) {
          svg.appendChild(svgEl("line", { x1: pm.sx.toFixed(1), y1: mapY(sm.lowerBound).toFixed(1), x2: pm.sx.toFixed(1), y2: mapY(sm.upperBound).toFixed(1), stroke: "#334155", "stroke-width": 1.2 }));
        }

        if (pm.yBoundary !== null) {
          var cy = mapY(pm.yBoundary);
          var isMr = isMrPlotted(pm);
          if (sm.status === "always-pass") {
            svg.appendChild(svgEl("circle", { cx: pm.sx.toFixed(1), cy: cy.toFixed(1), r: 4.8, fill: "#ffffff", stroke: "#059669", "stroke-width": 2.2 }));
          } else if (sm.status === "always-fail") {
            svg.appendChild(svgEl("circle", { cx: pm.sx.toFixed(1), cy: cy.toFixed(1), r: 4.8, fill: "#ffffff", stroke: "#dc2626", "stroke-width": 2.2 }));
          } else if (sm.converged) {
            svg.appendChild(svgEl("circle", { cx: pm.sx.toFixed(1), cy: cy.toFixed(1), r: 4.8, fill: "#0284c7", stroke: "#ffffff", "stroke-width": 1.6 }));
          } else {
            svg.appendChild(svgEl("circle", { cx: pm.sx.toFixed(1), cy: cy.toFixed(1), r: 4.8, fill: "#ffffff", stroke: "#d97706", "stroke-width": 2.2 }));
          }
          if (isMr) {
            var tagY = cy - 15 < padT + 12 ? cy + 20 : cy - 15;
            svg.appendChild(svgEl("circle", { cx: pm.sx.toFixed(1), cy: cy.toFixed(1), r: 8.5, fill: "none", stroke: "#dc2626", "stroke-width": 2, "stroke-dasharray": "3,2" }));
            svg.appendChild(svgEl("text", { x: pm.sx.toFixed(1), y: tagY.toFixed(1), "text-anchor": "middle", "font-size": 9.5, "font-weight": "bold", fill: "#b91c1c" }, "最严苛"));
          }
        }
      }

      // Axis titles
      var condTitle = cb.conditionAxis.label + (cb.conditionAxis.unit ? " (" + cb.conditionAxis.unit + ")" : "");
      var searchTitle = cb.searchAxis.label + (cb.searchAxis.unit ? " (" + cb.searchAxis.unit + ")" : "");
      svg.appendChild(svgEl("text", { x: (padL + plotW / 2).toFixed(1), y: H - 12, "text-anchor": "middle", "font-size": 11, "font-weight": "bold", fill: "#334155" }, condTitle));
      svg.appendChild(svgEl("text", { x: 18, y: (padT + plotH / 2).toFixed(1), "text-anchor": "middle", "font-size": 11, "font-weight": "bold", fill: "#334155", transform: "rotate(-90 18 " + (padT + plotH / 2).toFixed(1) + ")" }, searchTitle));

      // Interactive vertical crosshair & active point ring
      var crossLine = svgEl("line", { x1: padL, y1: padT, x2: padL, y2: padT + plotH, stroke: "#0f172a", "stroke-width": 1.2, "stroke-dasharray": "3,3", visibility: "hidden", "pointer-events": "none" });
      var activeRing = svgEl("circle", { cx: 0, cy: 0, r: 7, fill: "none", stroke: "#0284c7", "stroke-width": 2, visibility: "hidden", "pointer-events": "none" });
      svg.appendChild(crossLine);
      svg.appendChild(activeRing);

      // Per-slice vertical hit rects
      var sUnit = cb.searchAxis && cb.searchAxis.unit ? " " + cb.searchAxis.unit : "";
      for (var hi = 0; hi < plotted.length; hi++) {
        (function (item, iPos) {
          var leftX = iPos === 0 ? padL : 0.5 * (plotted[iPos - 1].sx + item.sx);
          var rightX = iPos === plotted.length - 1 ? padL + plotW : 0.5 * (item.sx + plotted[iPos + 1].sx);
          var w = Math.max(4, rightX - leftX);
          var hit = svgEl("rect", {
            "class": "sg-cb-slice-hit",
            x: leftX.toFixed(1),
            y: padT,
            width: w.toFixed(1),
            height: plotH,
            fill: "transparent",
          });
          hit.addEventListener("mouseenter", function () {
            crossLine.setAttribute("x1", item.sx.toFixed(1));
            crossLine.setAttribute("x2", item.sx.toFixed(1));
            crossLine.setAttribute("visibility", "visible");
            if (item.yBoundary !== null) {
              activeRing.setAttribute("cx", item.sx.toFixed(1));
              activeRing.setAttribute("cy", mapY(item.yBoundary).toFixed(1));
              activeRing.setAttribute("visibility", "visible");
            } else {
              activeRing.setAttribute("visibility", "hidden");
            }
            if (!readoutEl) return;
            clearEl(readoutEl);
            var sl = item.slice;
            addReadoutChip(readoutEl, cb.conditionAxis.label, sl.conditionLabel, null);
            addReadoutChip(
              readoutEl,
              "Last Pass",
              typeof sl.lastPassValue === "number" && isFinite(sl.lastPassValue) ? fmtNum(sl.lastPassValue, 4) + sUnit : "n/a",
              "#059669"
            );
            addReadoutChip(
              readoutEl,
              "First Fail",
              typeof sl.firstFailValue === "number" && isFinite(sl.firstFailValue) ? fmtNum(sl.firstFailValue, 4) + sUnit : "n/a",
              "#dc2626"
            );
            addReadoutChip(
              readoutEl,
              "Interval",
              item.hasBounds ? "[" + fmtNum(sl.lowerBound, 4) + ", " + fmtNum(sl.upperBound, 4) + "]" + sUnit : "n/a",
              "#0284c7"
            );
            addReadoutChip(readoutEl, "Direction", sl.direction || "n/a", null);
            var stColor = sl.status === "always-pass" ? "#059669" : sl.status === "always-fail" ? "#dc2626" : sl.converged ? "#0284c7" : "#d97706";
            addReadoutChip(readoutEl, "Status", String(sl.status || "unknown").toUpperCase() + (sl.converged ? " (converged)" : " (unconverged)"), stColor);
            addReadoutChip(readoutEl, "Evaluations", String(sl.evaluationsUsed), null);
          });
          hit.addEventListener("mouseleave", function () {
            crossLine.setAttribute("visibility", "hidden");
            activeRing.setAttribute("visibility", "hidden");
          });
          svg.appendChild(hit);
        })(plotted[hi], hi);
      }

      clearEl(chartBox);
      chartBox.appendChild(svg);
    }

    if (cbSel) cbSel.addEventListener("change", renderBoundary);
    if (cbBands) cbBands.addEventListener("change", renderBoundary);
    renderBoundary();
  }

  function initJointAnalysis() {
    var joint = data.jointAnalysis;
    if (!joint || typeof joint !== "object") return;
    if (Array.isArray(joint.heatmaps) && joint.heatmaps.length > 0) {
      initJointHeatmaps(joint.heatmaps);
    }
    if (Array.isArray(joint.conditionalBoundaries) && joint.conditionalBoundaries.length > 0) {
      initJointBoundaries(joint.conditionalBoundaries);
    }
  }

  /* ========================== 6. PARETO OPTIMIZATION WORKBENCH ========================== */
  function paretoObjLabel(obj) {
    if (obj === "min-cost") return "最低成本";
    if (obj === "max-margin") return "最大裕量";
    if (obj === "min-changes") return "最少改动";
    if (obj === "max-yield") return "最高良率";
    return "均衡推荐";
  }

  function paretoObjBadgeCls(obj) {
    if (obj === "balanced") return "sg-badge-info";
    if (obj === "min-cost") return "sg-badge-pass";
    if (obj === "max-margin") return "sg-badge-speedup";
    if (obj === "min-changes") return "sg-badge-warn";
    return "sg-badge-neutral";
  }

  function fmtUsdDelta(v) {
    if (typeof v !== "number" || !isFinite(v)) return "n/a";
    var sign = v < 0 ? "-" : "+";
    var abs = Math.abs(v);
    var digits = abs > 0 && abs < 0.1 ? 4 : 3;
    return sign + "$" + abs.toFixed(digits);
  }

  function fmtTolPct(fraction) {
    if (typeof fraction !== "number" || !isFinite(fraction)) return "未指定";
    return "±" + fmtNum(fraction * 100, 3) + "%";
  }

  function textSpan(text) {
    var span = document.createElement("span");
    span.textContent = String(text);
    return span;
  }

  function resolveParetoSolution(pareto, id) {
    var frontier = Array.isArray(pareto.frontier) ? pareto.frontier : [];
    function findById(targetId) {
      if (!targetId) return null;
      for (var i = 0; i < frontier.length; i++) {
        if (frontier[i] && frontier[i].id === targetId) return frontier[i];
      }
      if (pareto.closestInfeasible && pareto.closestInfeasible.id === targetId) {
        return pareto.closestInfeasible;
      }
      return null;
    }
    var recMap = pareto.recommendedByObjective || {};
    return (
      findById(id) ||
      findById(pareto.selectedSolutionId) ||
      findById(recMap[pareto.preferredObjective]) ||
      (frontier.length > 0 ? frontier[0] : null) ||
      pareto.closestInfeasible ||
      null
    );
  }

  function initParetoWorkbench() {
    var pareto = data.fixProposal && data.fixProposal.pareto;
    if (!pareto || typeof pareto !== "object") return;
    var chartBox = document.getElementById("sg-pareto-chart");
    var readoutEl = document.getElementById("sg-pareto-readout");
    var detailMetaEl = document.getElementById("sg-pareto-detail-meta");
    var changesetBodyEl = document.getElementById("sg-pareto-changeset-body");
    var selectEls = document.querySelectorAll("[data-pareto-select]");
    var axisBtns = document.querySelectorAll("[data-pareto-axes]");
    if (!chartBox && !changesetBodyEl) return;

    var frontier = Array.isArray(pareto.frontier) ? pareto.frontier : [];
    var allCandidates = Array.isArray(pareto.allCandidates) ? pareto.allCandidates : [];
    var axisMode = "cost-margin";
    var initialSol = resolveParetoSolution(pareto, null);
    var selectedId = initialSol ? initialSol.id : null;
    var metaMap = data.componentMetaByRef || {};

    function findFrontierById(id) {
      for (var i = 0; i < frontier.length; i++) {
        if (frontier[i] && frontier[i].id === id) return frontier[i];
      }
      if (pareto.closestInfeasible && pareto.closestInfeasible.id === id) {
        return pareto.closestInfeasible;
      }
      return null;
    }

    function showPointReadout(pt, isSelected) {
      if (!readoutEl) return;
      clearEl(readoutEl);
      if (pt.isBaseline) {
        addReadoutChip(readoutEl, "参考点", "原电路基线 (Baseline)", "#d97706");
        addReadoutChip(readoutEl, "BOM 增量", "+$0.000 (1.00×)", null);
        addReadoutChip(readoutEl, "通过率", (pt.passRate * 100).toFixed(1) + "%", pt.passesAll ? "#059669" : "#dc2626");
        addReadoutChip(readoutEl, "最差裕量", fmtSigned(pt.worstMargin, 4), pt.passesAll ? "#059669" : "#dc2626");
        if (typeof pt.safetyRadiusAlpha === "number" && isFinite(pt.safetyRadiusAlpha)) {
          addReadoutChip(readoutEl, "安全半径 α*", (pt.safetyRadiusAlpha * 100).toFixed(1) + "%", null);
        }
        return;
      }
      var title = pt.label ? pt.label + " (" + pt.id + ")" : pt.id;
      var col = pt.status === "frontier" ? "#059669" : pt.status === "dominated" ? "#94a3b8" : "#dc2626";
      addReadoutChip(readoutEl, isSelected ? "已选方案" : "候选", title, col);
      addReadoutChip(readoutEl, "状态", String(pt.status || "unknown").toUpperCase(), col);
      addReadoutChip(readoutEl, "BOM 增量", fmtUsdDelta(pt.estimatedBomDeltaUsd) + " (" + Number(pt.relativeCostIndex || 1).toFixed(2) + "×)", null);
      addReadoutChip(readoutEl, "改动件数", String(pt.changeCount), null);
      addReadoutChip(readoutEl, "通过率", (pt.passRate * 100).toFixed(1) + "%", pt.passesAll ? "#059669" : "#dc2626");
      addReadoutChip(readoutEl, "最差裕量", fmtSigned(pt.worstMargin, 4), pt.passesAll ? "#059669" : "#dc2626");
      if (typeof pt.safetyRadiusAlpha === "number" && isFinite(pt.safetyRadiusAlpha)) {
        addReadoutChip(readoutEl, "安全半径 α*", (pt.safetyRadiusAlpha * 100).toFixed(1) + "%", null);
      }
      if (pt.dominatedBy) {
        addReadoutChip(readoutEl, "被支配于", pt.dominatedBy, "#64748b");
      } else if (pt.rejectionReason) {
        addReadoutChip(readoutEl, "原因", pt.rejectionReason, "#dc2626");
      } else if (pt.summary) {
        addReadoutChip(readoutEl, "摘要", pt.summary, null);
      }
    }

    function renderSelectedDetail(sol) {
      if (detailMetaEl) {
        clearEl(detailMetaEl);
        if (sol) {
          appendBadge(detailMetaEl, "sg-badge-info", "当前方案: " + sol.label);
          var tags = Array.isArray(sol.objectiveTags) ? sol.objectiveTags : [];
          for (var ti = 0; ti < tags.length; ti++) {
            appendBadge(detailMetaEl, paretoObjBadgeCls(tags[ti]), paretoObjLabel(tags[ti]));
          }
          appendBadge(detailMetaEl, sol.passesAll ? "sg-badge-pass" : "sg-badge-fail", "最差裕量 " + fmtSigned(sol.worstMargin, 4));
          appendBadge(detailMetaEl, "sg-badge-neutral", "BOM 增量 " + fmtUsdDelta(sol.estimatedBomDeltaUsd) + " (" + Number(sol.relativeCostIndex || 1).toFixed(2) + "×)");
          if (sol.changeSet && sol.changeSet.id) {
            appendBadge(detailMetaEl, "sg-badge-neutral", "ChangeSet: " + sol.changeSet.id);
          }
          if (Array.isArray(sol.tradeoffNotes) && sol.tradeoffNotes.length > 0) {
            appendBadge(detailMetaEl, "sg-badge-neutral", sol.tradeoffNotes.join(" · "));
          }
        }
      }
      if (!changesetBodyEl) return;
      clearEl(changesetBodyEl);
      var changes = sol && sol.changeSet && Array.isArray(sol.changeSet.changes) ? sol.changeSet.changes : [];
      if (changes.length === 0) {
        var emptyTr = document.createElement("tr");
        var emptyTd = document.createElement("td");
        emptyTd.setAttribute("colspan", "6");
        emptyTd.className = "sg-empty";
        emptyTd.textContent = "该方案无器件参数变更。";
        emptyTr.appendChild(emptyTd);
        changesetBodyEl.appendChild(emptyTr);
        return;
      }
      var upgByRef = {};
      var upgrades = sol && Array.isArray(sol.upgrades) ? sol.upgrades : [];
      for (var ui = 0; ui < upgrades.length; ui++) {
        if (upgrades[ui] && upgrades[ui].ref) {
          upgByRef[String(upgrades[ui].ref).trim().toLowerCase()] = upgrades[ui];
        }
      }
      for (var ci = 0; ci < changes.length; ci++) {
        var ch = changes[ci];
        var upg = upgByRef[String(ch.ref || "").trim().toLowerCase()] || null;
        var meta = metaMap[ch.ref] || null;
        var tr = document.createElement("tr");

        var tdRef = document.createElement("td");
        tdRef.className = "sg-mono";
        var refStrong = document.createElement("strong");
        refStrong.textContent = String(ch.ref || "");
        tdRef.appendChild(refStrong);
        tr.appendChild(tdRef);

        var tdUid = document.createElement("td");
        tdUid.className = "sg-mono";
        tdUid.textContent = String(ch.uniqueId || "");
        tr.appendChild(tdUid);

        var tdVal = document.createElement("td");
        tdVal.className = "sg-mono";
        var relPct = (ch.relativeChange >= 0 ? "+" : "") + (ch.relativeChange * 100).toFixed(2) + "%";
        tdVal.appendChild(textSpan(String(ch.originalRaw || "") + " → "));
        var valStrong = document.createElement("strong");
        valStrong.textContent = String(ch.candidateFormatted || "");
        tdVal.appendChild(valStrong);
        tdVal.appendChild(textSpan(" "));
        appendBadge(tdVal, "sg-badge-info", String(ch.series || ""));
        var relSpan = document.createElement("span");
        relSpan.className = "sg-note";
        relSpan.textContent = " (" + relPct + ")";
        tdVal.appendChild(relSpan);
        tr.appendChild(tdVal);

        var tdSpec = document.createElement("td");
        tdSpec.className = "sg-mono";
        var specLines = [];
        if (upg && upg.toleranceUpgraded) {
          specLines.push("容差 " + fmtTolPct(upg.originalTolerance) + " → " + fmtTolPct(upg.candidateTolerance));
        }
        if (upg && upg.dielectricUpgraded) {
          specLines.push("介质 " + (upg.originalDielectric || "未指定") + " → " + (upg.candidateDielectric || "未指定"));
        }
        if (upg && upg.tc1Upgraded) {
          var srcTxt = upg.tc1UpgradeSource === "coupled-with-precision" ? " (随精度联动)" : upg.tc1UpgradeSource === "explicit-tc1" ? " (显式温漂)" : "";
          specLines.push(
            "温漂 " +
              (upg.originalTc1Ppm !== undefined ? String(upg.originalTc1Ppm) : "未指定") +
              " → " +
              (upg.candidateTc1Ppm !== undefined ? String(upg.candidateTc1Ppm) + " ppm/°C" : "未指定") +
              srcTxt
          );
        }
        if (specLines.length === 0) {
          var keepSpan = document.createElement("span");
          keepSpan.className = "sg-note";
          keepSpan.textContent = "维持原规格";
          tdSpec.appendChild(keepSpan);
        } else {
          for (var sli = 0; sli < specLines.length; sli++) {
            var lineDiv = document.createElement("div");
            lineDiv.textContent = specLines[sli];
            tdSpec.appendChild(lineDiv);
          }
        }
        tr.appendChild(tdSpec);

        var tdCost = document.createElement("td");
        tdCost.className = "sg-num";
        tdCost.textContent = upg ? fmtUsdDelta(upg.deltaUnitUsd) : "—";
        tr.appendChild(tdCost);

        var tdBom = document.createElement("td");
        tdBom.className = "sg-mono";
        var partParts = [];
        if (meta && meta.lcscPart) partParts.push(meta.lcscPart);
        if (meta && meta.deviceName) partParts.push(meta.deviceName);
        if (meta && meta.footprint) partParts.push(meta.footprint);
        var target = ch.bomTarget || null;
        var needsBom = !!(ch.bomActionRequired || target || (upg && (upg.toleranceUpgraded || upg.dielectricUpgraded || upg.tc1Upgraded)));
        if (!needsBom) {
          tdBom.textContent = partParts.length > 0 ? partParts.join(" / ") : "—";
        } else {
          if (partParts.length > 0) {
            tdBom.appendChild(textSpan(partParts.join(" / ")));
            tdBom.appendChild(document.createElement("br"));
          }
          var bomTitle = document.createElement("strong");
          bomTitle.textContent = "同步替换 BOM 料号";
          tdBom.appendChild(bomTitle);
          tdBom.appendChild(document.createElement("br"));
          var origTol = target && target.originalTolerance !== undefined ? target.originalTolerance : upg ? upg.originalTolerance : undefined;
          var recTol = target && target.recommendedTolerance !== undefined ? target.recommendedTolerance : upg ? upg.candidateTolerance : undefined;
          var fp = (target && target.footprint) || (meta && meta.footprint) || "未指定";
          var drift =
            target && target.tc1Ppm !== undefined
              ? target.tc1Ppm + " ppm/°C"
              : upg && upg.candidateTc1Ppm !== undefined
                ? upg.candidateTc1Ppm + " ppm/°C"
                : (target && target.dielectric) || (upg && upg.candidateDielectric) || "未指定";
          var lcsc = (target && target.lcscPart) || (meta && meta.lcscPart) || "未绑定";
          var mpn = (target && target.manufacturerPart) || "未绑定";
          var bomText = [
            "目标 " + String(ch.candidateFormatted || ""),
            "原容差 " + fmtTolPct(origTol),
            "推荐精度 " + fmtTolPct(recTol),
            "原封装 " + fp,
            "温漂/介质 " + drift,
            "原 LCSC " + lcsc,
            "原厂型号 " + mpn,
          ].join(" · ");
          tdBom.appendChild(textSpan(bomText));
        }
        tr.appendChild(tdBom);
        changesetBodyEl.appendChild(tr);
      }
    }

    function updateSelectControls() {
      for (var i = 0; i < selectEls.length; i++) {
        var el = selectEls[i];
        var sid = el.getAttribute("data-pareto-select");
        var isRow = el.getAttribute("data-pareto-role") === "row";
        el.classList.toggle(isRow ? "sg-pareto-row-active" : "sg-btn-active", sid === selectedId);
      }
    }

    function renderParetoChart() {
      if (!chartBox) return;
      var pts = [];
      var seen = {};
      var frontierById = {};
      for (var fi = 0; fi < frontier.length; fi++) {
        if (frontier[fi]) frontierById[frontier[fi].id] = frontier[fi];
      }
      function pickX(costDelta, chgCount) {
        return axisMode === "changes-margin" ? chgCount : costDelta;
      }
      for (var i = 0; i < allCandidates.length; i++) {
        var c = allCandidates[i];
        if (!c || typeof c.worstMargin !== "number" || !isFinite(c.worstMargin)) continue;
        var xv = pickX(c.estimatedBomDeltaUsd, c.changeCount);
        if (!isFinite(xv)) continue;
        seen[c.id] = true;
        var fs = frontierById[c.id] || null;
        pts.push({
          id: c.id,
          status: c.status,
          label: (fs && fs.label) || c.label || "",
          summary: c.summary || "",
          dominatedBy: c.dominatedBy || "",
          rejectionReason: c.rejectionReason || "",
          passesAll: !!c.passesAll,
          passRate: c.passRate,
          worstMargin: c.worstMargin,
          safetyRadiusAlpha: c.safetyRadiusAlpha,
          changeCount: c.changeCount,
          estimatedBomDeltaUsd: c.estimatedBomDeltaUsd,
          relativeCostIndex: c.relativeCostIndex,
          x: xv,
          y: c.worstMargin,
        });
      }
      for (var fj = 0; fj < frontier.length; fj++) {
        var s = frontier[fj];
        if (!s || seen[s.id] || typeof s.worstMargin !== "number" || !isFinite(s.worstMargin)) continue;
        seen[s.id] = true;
        pts.push({
          id: s.id,
          status: "frontier",
          label: s.label || "",
          summary: (s.tradeoffNotes || []).join(" · "),
          dominatedBy: "",
          rejectionReason: "",
          passesAll: !!s.passesAll,
          passRate: s.passRate,
          worstMargin: s.worstMargin,
          safetyRadiusAlpha: s.safetyRadiusAlpha,
          changeCount: s.changeCount,
          estimatedBomDeltaUsd: s.estimatedBomDeltaUsd,
          relativeCostIndex: s.relativeCostIndex,
          x: pickX(s.estimatedBomDeltaUsd, s.changeCount),
          y: s.worstMargin,
        });
      }
      if (pareto.closestInfeasible && !seen[pareto.closestInfeasible.id] && typeof pareto.closestInfeasible.worstMargin === "number" && isFinite(pareto.closestInfeasible.worstMargin)) {
        var ciSol = pareto.closestInfeasible;
        pts.push({
          id: ciSol.id,
          status: "infeasible",
          label: ciSol.label || "",
          summary: (ciSol.tradeoffNotes || []).join(" · "),
          dominatedBy: "",
          rejectionReason: pareto.failureReason || "",
          passesAll: false,
          passRate: ciSol.passRate,
          worstMargin: ciSol.worstMargin,
          safetyRadiusAlpha: ciSol.safetyRadiusAlpha,
          changeCount: ciSol.changeCount,
          estimatedBomDeltaUsd: ciSol.estimatedBomDeltaUsd,
          relativeCostIndex: ciSol.relativeCostIndex,
          x: pickX(ciSol.estimatedBomDeltaUsd, ciSol.changeCount),
          y: ciSol.worstMargin,
        });
      }

      var base = pareto.baselineReference || null;
      var hasBase = !!(base && typeof base.worstMargin === "number" && isFinite(base.worstMargin));
      var baseX = hasBase ? (axisMode === "changes-margin" ? 0 : base.estimatedBomDeltaUsd || 0) : 0;
      if (pts.length === 0 && !hasBase) {
        clearEl(chartBox);
        var em = document.createElement("div");
        em.className = "sg-empty";
        em.textContent = "暂无可绘制的 Pareto 候选散点。";
        chartBox.appendChild(em);
        return;
      }

      var xMin = hasBase ? baseX : Infinity;
      var xMax = hasBase ? baseX : -Infinity;
      var yMin = hasBase ? Math.min(0, base.worstMargin) : 0;
      var yMax = hasBase ? Math.max(0, base.worstMargin) : 0;
      for (var pi = 0; pi < pts.length; pi++) {
        if (pts[pi].x < xMin) xMin = pts[pi].x;
        if (pts[pi].x > xMax) xMax = pts[pi].x;
        if (pts[pi].y < yMin) yMin = pts[pi].y;
        if (pts[pi].y > yMax) yMax = pts[pi].y;
      }
      if (axisMode === "changes-margin") {
        xMin = Math.min(0, xMin);
        xMax = Math.max(xMin + 1, xMax);
      }
      var xSpan = xMax - xMin;
      var xPad = xSpan > 0 ? xSpan * 0.1 : axisMode === "changes-margin" ? 0.5 : 0.01;
      xMin = axisMode === "changes-margin" ? Math.max(-0.3, xMin - 0.35) : xMin - xPad;
      xMax = axisMode === "changes-margin" ? xMax + 0.5 : xMax + xPad;
      var ySpan = yMax - yMin;
      var yPad = ySpan > 0 ? ySpan * 0.14 : 0.1;
      yMin -= yPad;
      yMax += Math.max(yPad, ySpan * 0.18);

      var W = 880;
      var H = 340;
      var padL = 78;
      var padR = 148;
      var padT = 38;
      var padB = 54;
      var plotW = W - padL - padR;
      var plotH = H - padT - padB;
      function mapX(x) { return padL + ((x - xMin) / (xMax - xMin)) * plotW; }
      function mapY(y) { return padT + plotH - ((y - yMin) / (yMax - yMin)) * plotH; }

      var titleText =
        axisMode === "changes-margin"
          ? "Pareto 前沿权衡散点图 · 改动件数 vs 最差裕量"
          : "Pareto 前沿权衡散点图 · 估算 BOM 增量成本 (USD) vs 最差裕量";
      var svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": titleText });
      svg.appendChild(svgEl("text", { x: padL, y: 22, "font-size": 12, "font-weight": "bold", fill: "#0f172a" }, titleText));
      svg.appendChild(svgEl("rect", { x: padL, y: padT, width: plotW, height: plotH, fill: "#ffffff", stroke: "#cbd5e1", "stroke-width": 1 }));

      var zeroY = mapY(0);
      var clampedZeroY = Math.max(padT, Math.min(padT + plotH, zeroY));
      if (clampedZeroY > padT) {
        svg.appendChild(svgEl("rect", { x: padL, y: padT, width: plotW, height: (clampedZeroY - padT).toFixed(1), fill: "#ecfdf5", opacity: "0.55" }));
      }
      if (clampedZeroY < padT + plotH) {
        svg.appendChild(svgEl("rect", { x: padL, y: clampedZeroY.toFixed(1), width: plotW, height: (padT + plotH - clampedZeroY).toFixed(1), fill: "#fef2f2", opacity: "0.55" }));
      }

      var xTicks = [];
      if (axisMode === "changes-margin") {
        var maxInt = Math.min(12, Math.max(2, Math.ceil(xMax) + 1));
        for (var xi0 = 0; xi0 < maxInt; xi0++) {
          if (xi0 >= xMin && xi0 <= xMax) xTicks.push(xi0);
        }
      } else {
        xTicks = niceTicks(xMin, xMax, 5);
      }
      for (var xi = 0; xi < xTicks.length; xi++) {
        var gx = mapX(xTicks[xi]);
        if (gx < padL - 1 || gx > padL + plotW + 1) continue;
        svg.appendChild(svgEl("line", { x1: gx.toFixed(1), y1: padT, x2: gx.toFixed(1), y2: padT + plotH, stroke: "#e2e8f0", "stroke-width": 1 }));
        svg.appendChild(svgEl("text", { x: gx.toFixed(1), y: padT + plotH + 18, "text-anchor": "middle", "font-size": 10, fill: "#475569" }, axisMode === "changes-margin" ? String(Math.round(xTicks[xi])) : fmtUsdDelta(xTicks[xi])));
      }
      var yTicks = niceTicks(yMin, yMax, 5);
      for (var yi = 0; yi < yTicks.length; yi++) {
        var gy = mapY(yTicks[yi]);
        if (gy < padT - 1 || gy > padT + plotH + 1) continue;
        svg.appendChild(svgEl("line", { x1: padL, y1: gy.toFixed(1), x2: padL + plotW, y2: gy.toFixed(1), stroke: "#e2e8f0", "stroke-width": 1 }));
        svg.appendChild(svgEl("text", { x: padL - 8, y: (gy + 3.5).toFixed(1), "text-anchor": "end", "font-size": 10, fill: "#475569" }, fmtSigned(yTicks[yi], 4)));
      }
      var placedBoxes = [];
      if (zeroY >= padT && zeroY <= padT + plotH) {
        var redLabelY = zeroY - 6 < padT + 11 ? zeroY + 12 : zeroY - 6;
        svg.appendChild(svgEl("line", { x1: padL, y1: zeroY.toFixed(1), x2: padL + plotW, y2: zeroY.toFixed(1), stroke: "#dc2626", "stroke-width": 1.6, "stroke-dasharray": "6,4" }));
        svg.appendChild(svgEl("text", { x: padL + 8, y: redLabelY.toFixed(1), "text-anchor": "start", "font-size": 9.5, "font-weight": "bold", fill: "#dc2626" }, "y = 0 越限红线"));
        placedBoxes.push({ x0: padL + 6, y0: redLabelY - 11, x1: padL + 92, y1: redLabelY + 2 });
      }

      var fPts = [];
      for (var k = 0; k < pts.length; k++) {
        if (pts[k].status === "frontier") fPts.push(pts[k]);
      }
      fPts.sort(function (a, b) { return a.x !== b.x ? a.x - b.x : a.y - b.y; });
      if (fPts.length >= 2) {
        var poly = [];
        for (var fp = 0; fp < fPts.length; fp++) {
          poly.push(mapX(fPts[fp].x).toFixed(1) + "," + mapY(fPts[fp].y).toFixed(1));
        }
        svg.appendChild(svgEl("polyline", { fill: "none", stroke: "#0284c7", "stroke-width": 2, "stroke-dasharray": "5,3", points: poly.join(" ") }));
      }

      for (var ni = 0; ni < pts.length; ni++) {
        var np = pts[ni];
        if (np.status === "frontier") continue;
        var ncx = mapX(np.x);
        var ncy = mapY(np.y);
        if (np.status === "dominated") {
          svg.appendChild(svgEl("circle", { cx: ncx.toFixed(1), cy: ncy.toFixed(1), r: 4.5, fill: "#94a3b8", stroke: "#475569", "stroke-width": 1.2, opacity: "0.88" }));
        } else {
          svg.appendChild(svgEl("circle", { cx: ncx.toFixed(1), cy: ncy.toFixed(1), r: 4.5, fill: "#fee2e2", stroke: "#dc2626", "stroke-width": 1.5 }));
        }
      }

      if (hasBase) {
        var bx = mapX(baseX);
        var by = mapY(base.worstMargin);
        var br = 6.5;
        var bPts = bx.toFixed(1) + "," + (by - br).toFixed(1) + " " + (bx + br).toFixed(1) + "," + by.toFixed(1) + " " + bx.toFixed(1) + "," + (by + br).toFixed(1) + " " + (bx - br).toFixed(1) + "," + by.toFixed(1);
        var bLblY = by + 18 > padT + plotH - 4 ? by - 10 : by + 18;
        svg.appendChild(svgEl("polygon", { points: bPts, fill: "#d97706", stroke: "#ffffff", "stroke-width": 1.6 }));
        svg.appendChild(svgEl("text", { x: (bx + 8).toFixed(1), y: bLblY.toFixed(1), "font-size": 9.5, "font-weight": "bold", fill: "#b45309" }, "基线 Baseline"));
        placedBoxes.push({ x0: bx + 6, y0: bLblY - 11, x1: bx + 84, y1: bLblY + 2 });
      }

      var fCoords = [];
      for (var fi2 = 0; fi2 < fPts.length; fi2++) {
        var fpItem = fPts[fi2];
        var fcx = mapX(fpItem.x);
        var fcy = mapY(fpItem.y);
        fCoords.push({ item: fpItem, cx: fcx, cy: fcy });
        svg.appendChild(svgEl("circle", { cx: fcx.toFixed(1), cy: fcy.toFixed(1), r: 6.5, fill: "#059669", stroke: "#ffffff", "stroke-width": 1.8 }));
      }

      var lblOrder = fCoords.slice().sort(function (a, b) { return a.cy !== b.cy ? a.cy - b.cy : b.cx - a.cx; });
      function boxesOverlap(a, b) {
        var pad = 2.5;
        return !(a.x1 + pad < b.x0 || a.x0 - pad > b.x1 || a.y1 + pad < b.y0 || a.y0 - pad > b.y1);
      }
      function hitsDot(box) {
        for (var di = 0; di < fCoords.length; di++) {
          var d = fCoords[di];
          if (d.cx >= box.x0 - 7 && d.cx <= box.x1 + 7 && d.cy >= box.y0 - 7 && d.cy <= box.y1 + 7) return true;
        }
        return false;
      }
      for (var lo = 0; lo < lblOrder.length; lo++) {
        var cur = lblOrder[lo];
        var lblTxt = cur.item.label;
        if (!lblTxt) continue;
        var estW = Math.max(38, lblTxt.length * 9.5);
        var estH = 12;
        var cands = [
          { lx: cur.cx, ly: cur.cy - 13, anchor: "middle" },
          { lx: cur.cx - 12, ly: cur.cy + 3, anchor: "end" },
          { lx: cur.cx - 11, ly: cur.cy - 10, anchor: "end" },
          { lx: cur.cx + 11, ly: cur.cy - 10, anchor: "start" },
          { lx: cur.cx + 12, ly: cur.cy + 3, anchor: "start" },
          { lx: cur.cx, ly: cur.cy - 27, anchor: "middle" },
          { lx: cur.cx - 12, ly: cur.cy - 23, anchor: "end" },
          { lx: cur.cx + 12, ly: cur.cy - 23, anchor: "start" },
          { lx: cur.cx, ly: cur.cy + 21, anchor: "middle" },
        ];
        function candBox(c) {
          var x0 = c.anchor === "middle" ? c.lx - estW / 2 : c.anchor === "end" ? c.lx - estW : c.lx;
          return { x0: x0, y0: c.ly - estH, x1: x0 + estW, y1: c.ly + 1 };
        }
        function boxInPlot(b) {
          return b.x0 >= padL + 3 && b.x1 <= padL + plotW - 3 && b.y0 >= padT + 2 && b.y1 <= padT + plotH - 3;
        }
        var chosen = cands[0];
        var chosenBox = candBox(chosen);
        var picked = false;
        for (var pass = 0; pass < 2 && !picked; pass++) {
          var strictRed = pass === 0;
          for (var ci2 = 0; ci2 < cands.length; ci2++) {
            var cb = candBox(cands[ci2]);
            if (!boxInPlot(cb)) continue;
            if (strictRed && cb.y1 > zeroY - 1.5 && cb.y0 < zeroY + 1.5) continue;
            if (hitsDot(cb)) continue;
            var hitPrev = false;
            for (var pb = 0; pb < placedBoxes.length; pb++) {
              if (boxesOverlap(cb, placedBoxes[pb])) { hitPrev = true; break; }
            }
            if (hitPrev) continue;
            chosen = cands[ci2];
            chosenBox = cb;
            picked = true;
            break;
          }
        }
        if (!picked) {
          for (var fb = 0; fb < cands.length; fb++) {
            var fbb = candBox(cands[fb]);
            if (boxInPlot(fbb)) { chosen = cands[fb]; chosenBox = fbb; break; }
          }
        }
        placedBoxes.push(chosenBox);
        svg.appendChild(svgEl("text", { x: chosen.lx.toFixed(1), y: chosen.ly.toFixed(1), "text-anchor": chosen.anchor, "font-size": 10.5, "font-weight": "bold", fill: "#065f46" }, lblTxt));
      }

      var selectedRing = svgEl("circle", { "class": "sg-pareto-selected-ring", cx: 0, cy: 0, r: 10.5, fill: "none", stroke: "#0f172a", "stroke-width": 2.2, "stroke-dasharray": "3,2", visibility: "hidden", "pointer-events": "none" });
      var hoverRing = svgEl("circle", { cx: 0, cy: 0, r: 9.5, fill: "none", stroke: "#0284c7", "stroke-width": 2, visibility: "hidden", "pointer-events": "none" });
      svg.appendChild(selectedRing);
      svg.appendChild(hoverRing);

      for (var sr = 0; sr < pts.length; sr++) {
        if (pts[sr].id === selectedId) {
          selectedRing.setAttribute("cx", mapX(pts[sr].x).toFixed(1));
          selectedRing.setAttribute("cy", mapY(pts[sr].y).toFixed(1));
          selectedRing.setAttribute("visibility", "visible");
          break;
        }
      }

      var xAxisTitle = axisMode === "changes-margin" ? "改动器件件数 (Change Count)" : "估算 BOM 增量成本 (Estimated BOM Δ USD · 离线参考)";
      svg.appendChild(svgEl("text", { x: (padL + plotW / 2).toFixed(1), y: H - 12, "text-anchor": "middle", "font-size": 11, "font-weight": "bold", fill: "#334155" }, xAxisTitle));
      svg.appendChild(svgEl("text", { x: 18, y: (padT + plotH / 2).toFixed(1), "text-anchor": "middle", "font-size": 11, "font-weight": "bold", fill: "#334155", transform: "rotate(-90 18 " + (padT + plotH / 2).toFixed(1) + ")" }, "最差裕量 (Worst Margin)"));

      var legX = padL + plotW + 16;
      var legY = padT + 14;
      svg.appendChild(svgEl("text", { x: legX, y: padT + 2, "font-size": 10, "font-weight": "bold", fill: "#334155" }, "图例 Legend"));
      svg.appendChild(svgEl("circle", { cx: legX + 6, cy: legY + 4, r: 5.5, fill: "#059669", stroke: "#ffffff", "stroke-width": 1.4 }));
      svg.appendChild(svgEl("text", { x: legX + 18, y: legY + 8, "font-size": 9.5, fill: "#334155" }, "前沿方案 (" + frontier.length + ")"));
      svg.appendChild(svgEl("circle", { cx: legX + 6, cy: legY + 24, r: 6.5, fill: "none", stroke: "#0f172a", "stroke-width": 2, "stroke-dasharray": "3,2" }));
      svg.appendChild(svgEl("text", { x: legX + 18, y: legY + 28, "font-size": 9.5, fill: "#334155" }, "当前选中"));
      svg.appendChild(svgEl("circle", { cx: legX + 6, cy: legY + 44, r: 4.5, fill: "#94a3b8", stroke: "#475569", "stroke-width": 1.2 }));
      svg.appendChild(svgEl("text", { x: legX + 18, y: legY + 48, "font-size": 9.5, fill: "#334155" }, "被支配解 (" + (pareto.dominatedCount || 0) + ")"));
      svg.appendChild(svgEl("circle", { cx: legX + 6, cy: legY + 64, r: 4.5, fill: "#fee2e2", stroke: "#dc2626", "stroke-width": 1.5 }));
      svg.appendChild(svgEl("text", { x: legX + 18, y: legY + 68, "font-size": 9.5, fill: "#334155" }, "不可行解 (" + (pareto.infeasibleCount || 0) + ")"));
      svg.appendChild(svgEl("polygon", { points: (legX + 6) + "," + (legY + 79) + " " + (legX + 11) + "," + (legY + 84) + " " + (legX + 6) + "," + (legY + 89) + " " + (legX + 1) + "," + (legY + 84), fill: "#d97706", stroke: "#ffffff", "stroke-width": 1 }));
      svg.appendChild(svgEl("text", { x: legX + 18, y: legY + 88, "font-size": 9.5, fill: "#334155" }, "原电路基线"));
      svg.appendChild(svgEl("line", { x1: legX, y1: legY + 104, x2: legX + 14, y2: legY + 104, stroke: "#0284c7", "stroke-width": 2, "stroke-dasharray": "4,2" }));
      svg.appendChild(svgEl("text", { x: legX + 18, y: legY + 108, "font-size": 9.5, fill: "#334155" }, "Pareto 前沿"));
      svg.appendChild(svgEl("line", { x1: legX, y1: legY + 124, x2: legX + 14, y2: legY + 124, stroke: "#dc2626", "stroke-width": 1.6, "stroke-dasharray": "4,3" }));
      svg.appendChild(svgEl("text", { x: legX + 18, y: legY + 128, "font-size": 9.5, fill: "#dc2626" }, "y = 0 越限线"));

      if (hasBase) {
        var bHit = svgEl("circle", { "class": "sg-pareto-point-hit", "data-pareto-id": "__baseline__", cx: mapX(baseX).toFixed(1), cy: mapY(base.worstMargin).toFixed(1), r: 11, fill: "transparent" });
        bHit.addEventListener("mouseenter", function () {
          hoverRing.setAttribute("cx", mapX(baseX).toFixed(1));
          hoverRing.setAttribute("cy", mapY(base.worstMargin).toFixed(1));
          hoverRing.setAttribute("visibility", "visible");
          showPointReadout({ isBaseline: true, passesAll: base.passesAll, passRate: base.passRate, worstMargin: base.worstMargin, safetyRadiusAlpha: base.safetyRadiusAlpha }, false);
        });
        bHit.addEventListener("mouseleave", function () { hoverRing.setAttribute("visibility", "hidden"); });
        svg.appendChild(bHit);
      }

      for (var hi = 0; hi < pts.length; hi++) {
        (function (pt) {
          var hx = mapX(pt.x);
          var hy = mapY(pt.y);
          var hit = svgEl("circle", { "class": "sg-pareto-point-hit", "data-pareto-id": pt.id, cx: hx.toFixed(1), cy: hy.toFixed(1), r: 12, fill: "transparent" });
          hit.addEventListener("mouseenter", function () {
            hoverRing.setAttribute("cx", hx.toFixed(1));
            hoverRing.setAttribute("cy", hy.toFixed(1));
            hoverRing.setAttribute("visibility", "visible");
            showPointReadout(pt, pt.id === selectedId);
          });
          hit.addEventListener("mouseleave", function () {
            hoverRing.setAttribute("visibility", "hidden");
          });
          hit.addEventListener("click", function () {
            var sol = findFrontierById(pt.id);
            if (sol) {
              selectedId = sol.id;
              syncSelection();
              showPointReadout(pt, true);
            } else {
              showPointReadout(pt, false);
            }
          });
          svg.appendChild(hit);
        })(pts[hi]);
      }

      clearEl(chartBox);
      chartBox.appendChild(svg);
    }

    function syncSelection() {
      var sol = resolveParetoSolution(pareto, selectedId);
      if (sol) selectedId = sol.id;
      updateSelectControls();
      renderSelectedDetail(sol);
      renderParetoChart();
    }

    for (var si = 0; si < selectEls.length; si++) {
      (function (el) {
        el.addEventListener("click", function () {
          var sid = el.getAttribute("data-pareto-select");
          var sol = findFrontierById(sid);
          if (!sol) return;
          selectedId = sol.id;
          syncSelection();
          showPointReadout(
            {
              id: sol.id,
              status: sol.passesAll ? "frontier" : "infeasible",
              label: sol.label,
              summary: (sol.tradeoffNotes || []).join(" · "),
              passesAll: sol.passesAll,
              passRate: sol.passRate,
              worstMargin: sol.worstMargin,
              safetyRadiusAlpha: sol.safetyRadiusAlpha,
              changeCount: sol.changeCount,
              estimatedBomDeltaUsd: sol.estimatedBomDeltaUsd,
              relativeCostIndex: sol.relativeCostIndex,
            },
            true
          );
        });
      })(selectEls[si]);
    }

    for (var ai = 0; ai < axisBtns.length; ai++) {
      (function (btn) {
        btn.addEventListener("click", function () {
          axisMode = btn.getAttribute("data-pareto-axes") || "cost-margin";
          for (var j = 0; j < axisBtns.length; j++) {
            axisBtns[j].classList.toggle("sg-btn-active", axisBtns[j] === btn);
          }
          renderParetoChart();
        });
      })(axisBtns[ai]);
    }

    syncSelection();
  }

  /* ========================== 7. EXECUTIVE DECISION SUMMARY ========================== */
  function initDecisionSummary() {
    var copyBtn = document.getElementById("sg-copy-md-btn");
    var statusEl = document.getElementById("sg-copy-md-status");
    var fallbackWrap = document.getElementById("sg-copy-md-fallback-wrap");
    var fallbackEl = document.getElementById("sg-copy-md-fallback");
    if (!copyBtn) return;

    var summaryText =
      typeof data.decisionMarkdown === "string" && data.decisionMarkdown.length > 0
        ? data.decisionMarkdown
        : "";

    function setStatus(msg, isError) {
      if (!statusEl) return;
      statusEl.textContent = msg;
      if (statusEl.style) {
        statusEl.style.color = isError ? "#b45309" : "#059669";
      }
    }

    function revealFallback() {
      if (fallbackWrap && fallbackEl) {
        fallbackEl.value = summaryText;
        fallbackEl.textContent = summaryText;
        fallbackWrap.hidden = false;
        if (typeof fallbackWrap.removeAttribute === "function") {
          fallbackWrap.removeAttribute("hidden");
        }
        if (fallbackWrap.style) {
          fallbackWrap.style.display = "block";
        }
        if (typeof fallbackEl.select === "function") {
          try {
            fallbackEl.select();
          } catch (_selErr) {
            /* ignore in headless or mock DOM */
          }
        }
        setStatus("离线剪贴板受限：已展开下方摘要框，请按 Ctrl+C 复制", true);
      } else {
        setStatus("当前离线环境未授予剪贴板权限，请手动导出复核摘要", true);
      }
    }

    function tryLegacyExecCommand() {
      if (
        typeof document.execCommand !== "function" ||
        !document.body ||
        typeof document.body.appendChild !== "function"
      ) {
        return false;
      }
      var ta = null;
      try {
        ta = document.createElement("textarea");
        ta.value = summaryText;
        if (typeof ta.setAttribute === "function") {
          ta.setAttribute("readonly", "readonly");
        }
        if (ta.style) {
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          ta.style.left = "-9999px";
        }
        document.body.appendChild(ta);
        if (typeof ta.select === "function") {
          ta.select();
        }
        var ok = !!document.execCommand("copy");
        if (typeof document.body.removeChild === "function") {
          document.body.removeChild(ta);
        }
        return ok;
      } catch (_err) {
        if (ta && document.body && typeof document.body.removeChild === "function") {
          try {
            document.body.removeChild(ta);
          } catch (_rmErr) {
            /* ignore */
          }
        }
        return false;
      }
    }

    copyBtn.addEventListener("click", function () {
      if (!summaryText) {
        setStatus("无可复制的 Markdown 复核摘要", true);
        return;
      }
      if (
        typeof navigator !== "undefined" &&
        navigator &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === "function"
      ) {
        try {
          var p = navigator.clipboard.writeText(summaryText);
          if (p && typeof p.then === "function") {
            p.then(
              function () {
                setStatus("已复制 Markdown 复核摘要（共 " + summaryText.length + " 字）", false);
              },
              function () {
                if (tryLegacyExecCommand()) {
                  setStatus("已通过兼容模式复制 Markdown 复核摘要", false);
                } else {
                  revealFallback();
                }
              }
            );
            return;
          }
          setStatus("已复制 Markdown 复核摘要（共 " + summaryText.length + " 字）", false);
          return;
        } catch (_clipErr) {
          /* fall through to execCommand fallback */
        }
      }
      if (tryLegacyExecCommand()) {
        setStatus("已通过兼容模式复制 Markdown 复核摘要", false);
      } else {
        revealFallback();
      }
    });
  }

  initDecisionSummary();
  initWaveforms();
  initHistograms();
  initTornado();
  initJointAnalysis();
  initParetoWorkbench();
  initDiagnostics();
  initNetlistViewer();
})();
