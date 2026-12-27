import json, sys
for n in json.load(open(sys.argv[1] + "/tree.json", encoding="utf-8")):
    boxes = sorted({b["box"] for b in n["blocks"] if b["box"]})
    print("    " * (n["level"] - 1) + f"L{n['level']} {n['title']}  (p{n['page']}) - {len(n['blocks'])} blocks"
          + (f"  | boxes: {', '.join(boxes)}" if boxes else ""))