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
          " | raw " +
          b.rawPointCount +
          " pts (plotted " +
          plotPts +
          (b.downsampled ? ", min-max decimated" : ", lossless") +
          ")";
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
      svg.appendChild(svgEl("text", { x: padL + plotW / 2, y: H - 6, "text-anchor": "middle", "font-size": 11, fill: "#334155", "font-weight": "bold" }, b.xLabel + (b.xUnit ? " (" + b.xUnit + ")" : "") + (isLog ? " [log]" : "")));
      svg.appendChild(svgEl("text", { x: 16, y: padT + mainH / 2, "text-anchor": "middle", "font-size": 11, fill: "#334155", "font-weight": "bold", transform: "rotate(-90 16 " + (padT + mainH / 2) + ")" }, b.yLabel + (b.yUnit ? " (" + b.yUnit + ")" : "")));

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
        svg.appendChild(svgEl("text", { x: 16, y: pTopY + phaseH / 2, "text-anchor": "middle", "font-size": 11, fill: "#334155", "font-weight": "bold", transform: "rotate(-90 16 " + (pTopY + phaseH / 2) + ")" }, "Phase (deg)"));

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
              addReadoutChip(readoutEl, "Nominal", txtN, "#0284c7");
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
              addReadoutChip(readoutEl, "Worst (" + b.worstCorner.caseId + ")", fmtNum(yw, 4) + " " + b.yUnit, "#ea580c");
            }
          } else {
            crossDotWorst.setAttribute("visibility", "hidden");
          }

          if (showEnv && b.envelope) {
            var elow = interpAt(b.envelope.x, b.envelope.yMin, targetX, isLog);
            var ehigh = interpAt(b.envelope.x, b.envelope.yMax, targetX, isLog);
            if (elow !== null && ehigh !== null) {
              addReadoutChip(readoutEl, "Envelope", "[" + fmtNum(elow, 4) + ", " + fmtNum(ehigh, 4) + "] " + b.yUnit, "#38bdf8");
            }
          }

          if (showAfterNom && a && a.nominal) {
            var ya = interpAt(a.nominal.x, a.nominal.y, targetX, isLog);
            if (ya !== null) {
              crossDotAfter.setAttribute("cx", cx.toFixed(1));
              crossDotAfter.setAttribute("cy", mapY(ya).toFixed(1));
              crossDotAfter.setAttribute("visibility", "visible");
              addReadoutChip(readoutEl, "After Fix", fmtNum(ya, 4) + " " + b.yUnit, "#059669");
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
      svg.appendChild(svgEl("text", { x: 16, y: padT + plotH / 2, "text-anchor": "middle", "font-size": 11, fill: "#334155", "font-weight": "bold", transform: "rotate(-90 16 " + (padT + plotH / 2) + ")" }, "Samples"));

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
            addReadoutChip(readoutEl, "Bin", "[" + fmtNum(bin.x0, 4) + ", " + fmtNum(bin.x1, 4) + "]" + u, null);
            if (showBefore) {
              var pctB = h.beforeSampleCount > 0 ? ((bin.beforeCount / h.beforeSampleCount) * 100).toFixed(1) + "%" : "0%";
              addReadoutChip(readoutEl, "Before", bin.beforeCount + " (" + pctB + ")", outOfSpec ? "#ef4444" : "#3b82f6");
            }
            if (showAfter && bin.afterCount !== undefined) {
              var pctA = h.afterSampleCount > 0 ? ((bin.afterCount / h.afterSampleCount) * 100).toFixed(1) + "%" : "0%";
              addReadoutChip(readoutEl, "After Fix", bin.afterCount + " (" + pctA + ")", "#10b981");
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
        drawMarker(h.before.mean, "Mean", "#0284c7", null, 38);
        drawMarker(h.before.p95, "P95", "#64748b", "2,3", 14);
      }
      if (showAfter && h.after) {
        drawMarker(h.after.mean, "After Mean", "#047857", null, 52);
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
        em.textContent = "No ranked sensitivity entries for this limit.";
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
          ? "Spearman rho (-1 .. +1)"
          : mode === "oat"
            ? "Signed Normalized OAT Share (-1 .. +1)"
            : "Signed Composite Score (-1 .. +1)";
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
          var netTxt = item.nets && item.nets.length ? item.nets.slice(0, 3).join(", ") : "(no nets)";
          svg.appendChild(svgEl("text", { x: padL - 10, y: cy + 11, "text-anchor": "end", "font-size": 9.5, fill: "#64748b" }, netTxt));

          svg.appendChild(svgEl("rect", { x: bx.toFixed(1), y: (cy - 9).toFixed(1), width: Math.max(1.5, barW).toFixed(1), height: 18, rx: 3, fill: barColor, opacity: "0.86" }));
          svg.appendChild(svgEl("text", { x: padL + plotW + 8, y: cy + 4, "text-anchor": "start", "font-size": 10.5, fill: "#334155" }, (clamped > 0 ? "+" : "") + clamped.toFixed(3)));

          var hit = svgEl("rect", { x: 0, y: padT + rowIdx * rowH, width: W, height: rowH, fill: "transparent", style: "cursor: pointer;" });
          hit.addEventListener("mouseenter", function () {
            if (!readoutEl) return;
            clearEl(readoutEl);
            addReadoutChip(readoutEl, "Component", item.ref + " [" + dirSym + "]", barColor);
            addReadoutChip(readoutEl, "Nets", (item.nets || []).join(", ") || "none", null);
            addReadoutChip(readoutEl, "Combined", fmtNum(item.combinedScore, 4), null);
            addReadoutChip(readoutEl, "Spearman rho", item.spearmanAvailable ? fmtNum(item.spearmanRho, 4) : "n/a", null);
            addReadoutChip(readoutEl, "OAT delta", item.oatAvailable ? fmtNum(item.oatDelta, 4) : "n/a", null);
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
          if (statusEl) statusEl.textContent = ok ? "Copied .cir to clipboard" : "Copy failed";
        };
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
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
        if (statusEl) statusEl.textContent = "Downloaded " + fname;
      });
    }

    updateViewer();
  }

  initWaveforms();
  initHistograms();
  initTornado();
  initDiagnostics();
  initNetlistViewer();
})();
