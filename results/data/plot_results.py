"""
Evaluation result visualizations for the Takaro MCP bachelor's thesis.
Generates all figures to ../latex-hogent-bachproef/graphics/
"""

import pandas as pd
import matplotlib.pyplot as plt
import matplotlib.patches as mpatches
import numpy as np
import seaborn as sns
from pathlib import Path

# ── Paths ──────────────────────────────────────────────────────────────────
DATA_DIR    = Path(__file__).parent
OUT_DIR     = Path(__file__).parent.parent / "latex-hogent-bachproef" / "graphics"
COMBINED    = DATA_DIR / "output" / "combined_normalized.csv"
TOOL_DIST   = DATA_DIR / "tool_distribution.csv"

# ── Load data ──────────────────────────────────────────────────────────────
df = pd.read_csv(COMBINED)
td = pd.read_csv(TOOL_DIST)

# Numeric coercion
numeric_cols = [
    "cost_usd", "duration_ms", "error_count", "shot_count",
    "zero_shot_success", "self_correction_count", "num_turns",
    "tool_call_count", "lines_of_code", "total_tokens",
    "input_tokens", "output_tokens", "reasoning_tokens",
    "cache_read_tokens", "cache_creation_tokens",
    "build_duration_ms", "test_duration_ms", "throughput_tools_per_min",
    "module_complexity", "push_attempt_count"
]
for col in numeric_cols:
    df[col] = pd.to_numeric(df[col], errors="coerce")

# ── Style ──────────────────────────────────────────────────────────────────
MODEL_ORDER  = ["Haiku", "Sonnet", "Opus"]
MODEL_COLORS = {"Haiku": "#4C9ED9", "Sonnet": "#F5A623", "Opus": "#7BC67E"}
PALETTE      = [MODEL_COLORS[m] for m in MODEL_ORDER]

MODULE_ORDER = sorted(df["module_name"].unique())

plt.rcParams.update({
    "figure.dpi": 150,
    "font.family": "sans-serif",
    "axes.spines.top": False,
    "axes.spines.right": False,
    "axes.titlesize": 13,
    "axes.labelsize": 11,
})

# ── Helper ─────────────────────────────────────────────────────────────────
def save(name: str):
    path = OUT_DIR / f"{name}.png"
    plt.savefig(path, bbox_inches="tight", dpi=150)
    plt.close()
    print(f"  saved: {path.name}")


# ══════════════════════════════════════════════════════════════════════════
# 1. Zero-shot vs total success per model
# ══════════════════════════════════════════════════════════════════════════
fig, ax = plt.subplots(figsize=(6, 4))
x = np.arange(len(MODEL_ORDER))
width = 0.35

total_success  = [df[df.model_name == m]["success"].sum() for m in MODEL_ORDER]
zeroshot_success = [df[df.model_name == m]["zero_shot_success"].sum() for m in MODEL_ORDER]

bars1 = ax.bar(x - width/2, total_success,    width, label="Totaal geslaagd", color=PALETTE, alpha=0.9)
bars2 = ax.bar(x + width/2, zeroshot_success, width, label="Zero-shot geslaagd",
               color=PALETTE, alpha=0.45, edgecolor="grey", linewidth=0.8)

ax.set_xticks(x)
ax.set_xticklabels(MODEL_ORDER)
ax.set_ylabel("Aantal modules (/ 11)")
ax.set_ylim(0, 13)
ax.set_title("Succes en zero-shot succes per model")
ax.legend()
ax.bar_label(bars1, padding=3, fontsize=10)
ax.bar_label(bars2, padding=3, fontsize=10)
save("fig_succes_zeroshot")


# ══════════════════════════════════════════════════════════════════════════
# 2. Shot count heatmap (module × model)
# ══════════════════════════════════════════════════════════════════════════
pivot = df.pivot(index="module_name", columns="model_name", values="shot_count")[MODEL_ORDER]
pivot = pivot.reindex(MODULE_ORDER)

fig, ax = plt.subplots(figsize=(7, 6))
cmap = sns.color_palette("YlOrRd", as_cmap=True)
sns.heatmap(
    pivot, annot=True, fmt=".0f", cmap=cmap,
    linewidths=0.5, linecolor="white",
    cbar_kws={"label": "Correctiepogingen (shots)"},
    ax=ax
)
ax.set_xlabel("")
ax.set_ylabel("")
ax.set_title("Aantal correctiepogingen per module en model\n(1 = zero-shot geslaagd)")
ax.tick_params(axis="x", rotation=0)
ax.tick_params(axis="y", rotation=0)
save("fig_shots_heatmap")


# ══════════════════════════════════════════════════════════════════════════
# 3. Cost per model — total + per-run boxplot side by side
# ══════════════════════════════════════════════════════════════════════════
fig, axes = plt.subplots(1, 2, figsize=(10, 4))

# 3a. Total cost bar
total_costs = [df[df.model_name == m]["cost_usd"].sum() for m in MODEL_ORDER]
bars = axes[0].bar(MODEL_ORDER, total_costs, color=PALETTE, alpha=0.9)
axes[0].set_title("Totale kost (11 modules)")
axes[0].set_ylabel("USD")
axes[0].bar_label(bars, fmt="$%.2f", padding=4, fontsize=10)
axes[0].set_ylim(0, max(total_costs) * 1.25)

# 3b. Per-run boxplot
data_per_model = [df[df.model_name == m]["cost_usd"].values for m in MODEL_ORDER]
bp = axes[1].boxplot(data_per_model, labels=MODEL_ORDER, patch_artist=True, notch=False)
for patch, color in zip(bp["boxes"], PALETTE):
    patch.set_facecolor(color)
    patch.set_alpha(0.8)
axes[1].set_title("Kostenverdeling per run")
axes[1].set_ylabel("USD per run")

plt.suptitle("Kostenvergelijking per model", fontsize=13, y=1.01)
plt.tight_layout()
save("fig_kosten")


# ══════════════════════════════════════════════════════════════════════════
# 4. Duration boxplot per model
# ══════════════════════════════════════════════════════════════════════════
fig, ax = plt.subplots(figsize=(6, 4))
data_dur = [df[df.model_name == m]["duration_ms"].values / 1000 for m in MODEL_ORDER]
bp = ax.boxplot(data_dur, labels=MODEL_ORDER, patch_artist=True)
for patch, color in zip(bp["boxes"], PALETTE):
    patch.set_facecolor(color)
    patch.set_alpha(0.8)
ax.set_ylabel("Uitvoeringstijd (seconden)")
ax.set_title("Uitvoeringstijd per model")
save("fig_duration")


# ══════════════════════════════════════════════════════════════════════════
# 5. Error count per model (bar + individual points)
# ══════════════════════════════════════════════════════════════════════════
fig, ax = plt.subplots(figsize=(6, 4))
for i, model in enumerate(MODEL_ORDER):
    subset = df[df.model_name == model]["error_count"]
    ax.bar(i, subset.mean(), color=MODEL_COLORS[model], alpha=0.85, label=model)
    ax.scatter([i] * len(subset), subset, color="black", s=18, zorder=5, alpha=0.6)

ax.set_xticks(range(len(MODEL_ORDER)))
ax.set_xticklabels(MODEL_ORDER)
ax.set_ylabel("Aantal toolfouten")
ax.set_title("Gemiddeld aantal toolfouten per run\n(punten = individuele runs)")
save("fig_errors")


# ══════════════════════════════════════════════════════════════════════════
# 6. Token breakdown stacked bar per model
# ══════════════════════════════════════════════════════════════════════════
fig, ax = plt.subplots(figsize=(7, 4))

categories = {
    "Nieuwe invoertokens":  "input_tokens",
    "Cache-leestokens":     "cache_read_tokens",
    "Redeneerblokken":      "reasoning_tokens",
    "Antwoordtokens":       "response_tokens",
}
colors = ["#E57373", "#81C784", "#FFB74D", "#64B5F6"]

bottoms = np.zeros(len(MODEL_ORDER))
for (label, col), color in zip(categories.items(), colors):
    vals = [df[df.model_name == m][col].mean() / 1e6 for m in MODEL_ORDER]
    ax.bar(MODEL_ORDER, vals, bottom=bottoms, label=label, color=color, alpha=0.9)
    bottoms += np.array(vals)

ax.set_ylabel("Gemiddeld tokenverbruik (miljoen)")
ax.set_title("Tokenopbouw per model (gemiddeld per run)")
ax.legend(loc="upper right", fontsize=9)
save("fig_tokens")


# ══════════════════════════════════════════════════════════════════════════
# 7. Top 10 tools — horizontal bar
# ══════════════════════════════════════════════════════════════════════════
tool_totals = td.groupby("tool")["count"].sum().sort_values(ascending=False).head(10)
# Shorten tool names for readability
tool_totals.index = tool_totals.index.str.replace("mcp__takaro__", "", regex=False)

fig, ax = plt.subplots(figsize=(8, 5))
bars = ax.barh(tool_totals.index[::-1], tool_totals.values[::-1], color="#5C85C9", alpha=0.85)
ax.set_xlabel("Totaal aantal aanroepen")
ax.set_title("Top 10 meest gebruikte MCP-tools (33 runs gecombineerd)")
ax.bar_label(bars, padding=3, fontsize=9)
save("fig_tools_top10")


# ══════════════════════════════════════════════════════════════════════════
# 8. Lines of code — box plot per model
# ══════════════════════════════════════════════════════════════════════════
fig, ax = plt.subplots(figsize=(6, 4))
data_loc = [df[df.model_name == m]["lines_of_code"].values for m in MODEL_ORDER]
bp = ax.boxplot(data_loc, labels=MODEL_ORDER, patch_artist=True)
for patch, color in zip(bp["boxes"], PALETTE):
    patch.set_facecolor(color)
    patch.set_alpha(0.8)
ax.set_ylabel("Regelcode (LOC)")
ax.set_title("Gegenereerde codeomvang per model\n(inclusief uitschieters)")
save("fig_loc")


# ══════════════════════════════════════════════════════════════════════════
# 9. Shot distribution (1/2/3+) per model — grouped bar
# ══════════════════════════════════════════════════════════════════════════
fig, ax = plt.subplots(figsize=(7, 4))
x = np.arange(3)   # shot buckets: 1, 2, 3+
width = 0.25
buckets = ["1 (zero-shot)", "2", "3+"]

for i, model in enumerate(MODEL_ORDER):
    subset = df[df.model_name == model]["shot_count"]
    counts = [
        (subset == 1).sum(),
        (subset == 2).sum(),
        (subset >= 3).sum(),
    ]
    ax.bar(x + i * width, counts, width, label=model,
           color=MODEL_COLORS[model], alpha=0.85)

ax.set_xticks(x + width)
ax.set_xticklabels(buckets)
ax.set_ylabel("Aantal modules")
ax.set_title("Verdeling van correctiepogingen per model")
ax.legend()
save("fig_shot_distribution")


# ══════════════════════════════════════════════════════════════════════════
# 10. Tool usage per model — stacked bar (top 8 tools)
# ══════════════════════════════════════════════════════════════════════════
# Map model names in td to short names
model_name_map = {
    "claude-haiku-4-5-20251001": "Haiku",
    "claude-sonnet-4-6":         "Sonnet",
    "claude-opus-4-7":           "Opus",
}
td["model_short"] = td["model"].map(model_name_map)

top_tools = td.groupby("tool")["count"].sum().sort_values(ascending=False).head(8).index
td_top = td[td["tool"].isin(top_tools)]
pivot_tools = td_top.groupby(["model_short", "tool"])["count"].sum().unstack(fill_value=0)
pivot_tools = pivot_tools.reindex(MODEL_ORDER)
pivot_tools.columns = pivot_tools.columns.str.replace("mcp__takaro__", "", regex=False)

fig, ax = plt.subplots(figsize=(9, 5))
pivot_tools.plot(kind="bar", ax=ax, alpha=0.85, edgecolor="white", linewidth=0.5)
ax.set_xlabel("")
ax.set_xticklabels(MODEL_ORDER, rotation=0)
ax.set_ylabel("Totaal aantal aanroepen")
ax.set_title("Toolgebruik per model (top 8 tools)")
ax.legend(title="Tool", bbox_to_anchor=(1.01, 1), loc="upper left", fontsize=9)
plt.tight_layout()
save("fig_tools_per_model")


# ══════════════════════════════════════════════════════════════════════════
# 11. Cost vs module complexity scatter
# ══════════════════════════════════════════════════════════════════════════
fig, ax = plt.subplots(figsize=(7, 5))
for model in MODEL_ORDER:
    subset = df[df.model_name == model]
    ax.scatter(
        subset["module_complexity"], subset["cost_usd"],
        label=model, color=MODEL_COLORS[model],
        s=70, alpha=0.85, edgecolors="white", linewidth=0.5
    )

ax.set_xlabel("Modulecomplexiteit (aantal componenttypes)")
ax.set_ylabel("Kost (USD)")
ax.set_title("Kost versus modulecomplexiteit per run")
ax.legend()
save("fig_cost_complexity")


# ══════════════════════════════════════════════════════════════════════════
# 12. Self-correction count vs cost (Haiku only — most variation)
# ══════════════════════════════════════════════════════════════════════════
fig, ax = plt.subplots(figsize=(6, 4))
for model in MODEL_ORDER:
    subset = df[df.model_name == model]
    ax.scatter(
        subset["self_correction_count"], subset["cost_usd"],
        label=model, color=MODEL_COLORS[model],
        s=70, alpha=0.85, edgecolors="white", linewidth=0.5
    )
ax.set_xlabel("Aantal zelfcorrecties")
ax.set_ylabel("Kost (USD)")
ax.set_title("Relatie tussen zelfcorrecties en kost")
ax.legend()
save("fig_correction_cost")


print("\nAlle figuren opgeslagen.")
