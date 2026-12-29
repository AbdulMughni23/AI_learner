import sys, time
from pathlib import Path
from .common import Progress, runtime
from .parse import parse
from .tree import read_items, structure
from .formulas import formulas
from .chunks import make_chunks
from .embed import embed


def run(pdf, out, pages=None, model=""):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    progress, rt, start = Progress(out), runtime(), time.time()
    try:
        progress("parse", 0, f"reading the PDF on {rt['device']} (OCR on)")
        doc = parse(pdf, out, pages, rt)
        progress("structure", 35, "building the chapter tree")
        tree = structure(read_items(doc), out, progress, model=model)
        progress("formulas", 55, f"converting formulas ({rt['formula_mode']})")
        latex = formulas(pdf, out, doc, rt, progress, model=model)
        progress("chunks", 75, "making chunks and figures")
        chunks = make_chunks(out, doc, tree, latex)
        progress("embed", 85, f"embedding {len(chunks)} chunks")
        embed(out, chunks, rt)
        progress("done", 100, f"{len(chunks)} chunks, {len(latex)} formulas in {time.time() - start:.0f} s")
    except Exception as e:
        progress("error", -1, f"{type(e).__name__}: {e}")
        raise


if __name__ == "__main__":  # python ingest.py book.pdf out_folder [first last]
    run(sys.argv[1], sys.argv[2], (int(sys.argv[3]), int(sys.argv[4])) if len(sys.argv) > 4 else None)


