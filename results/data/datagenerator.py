import pandas as pd
from pathlib import Path

path = Path(r"D:\BachMCP\data")

all_dfs = []

csv_files = list(path.glob("*.csv"))

for file in csv_files:
    df = pd.read_csv(file)

    df = df[["name", "value"]]

    df = df.set_index("name").T

    df["source_file"] = file.stem
    df[["module_name", "model_name"]] = df["source_file"].str.split("-", n=1, expand=True)   
    all_dfs.append(df)

# Combine everything into one dataframe
final_df = pd.concat(all_dfs, ignore_index=True)

print(final_df)

# Export
final_df.to_csv(path / "output/combined.csv", index=False)