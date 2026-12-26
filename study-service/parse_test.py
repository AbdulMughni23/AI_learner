import os
os.environ["DISABLE_KERNEL_MAPPING"] = "1"  # no Triton on Windows/RTX 2060
os.environ["DISABLE_TELEMETRY"] = "yes"     # don't send usage stats to Hugging Face

import sys, time
from pathlib import Path

from docling.datamodel.accelerator_options import AcceleratorDevice, AcceleratorOptions
from docling.datamodel.base_models import InputFormat
from docling.datamodel.pipeline_options import PdfPipelineOptions
from docling.document_converter import DocumentConverter, PdfFormatOption
from docling_core.types.doc import DocItemLabel, ImageRefMode
from docling.datamodel.settings import settings
settings.perf.elements_batch_size = 2  # formulas 2 at a time, to fit in 6 GB

import torch


def local_formulas_ok():
    if not torch.cuda.is_available():
        return False
    free, _ = torch.cuda.mem_get_info()
    real_bf16 = torch.cuda.is_bf16_supported(including_emulation=False)
    return real_bf16 and free > 5 * 1024**3  # needs real bf16 and 5 GB free


FORMULA_MODE = os.environ.get("FORMULA_MODE", "auto")  # auto | local | cloud
use_local = FORMULA_MODE == "local" or (FORMULA_MODE == "auto" and local_formulas_ok())
print("Formula conversion:", "local (Docling)" if use_local else "cloud (separate step)")



pdf, first, last = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
out = Path(__file__).parent / "parse_out"
out.mkdir(exist_ok=True)

opts = PdfPipelineOptions()
opts.do_ocr = True                   # read text inside images too
opts.do_table_structure = True
opts.do_formula_enrichment = use_local   # formulas -> LaTeX
opts.generate_picture_images = True  # keep cropped figures
opts.images_scale = 2.0              # sharper figure crops
opts.accelerator_options = AcceleratorOptions(device=AcceleratorDevice.CUDA)

converter = DocumentConverter(
    format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=opts)}
)

start = time.time()
doc = converter.convert(pdf, page_range=(first, last)).document
print(f"\nParsed pages {first}-{last} in {time.time() - start:.0f} s\n")

counts = {"headings": 0, "figures": 0, "tables": 0, "formulas": 0}
for item, _ in doc.iterate_items():
    page = item.prov[0].page_no if item.prov else "?"
    if item.label in (DocItemLabel.TITLE, DocItemLabel.SECTION_HEADER):
        counts["headings"] += 1
        level = getattr(item, "level", 1)
        print(f"{'    ' * (level - 1)}# {item.text}   (p{page}, level {level})")
    elif item.label == DocItemLabel.PICTURE:
        counts["figures"] += 1
        print(f"      [FIGURE p{page}] {item.caption_text(doc)[:80]}")
    elif item.label == DocItemLabel.TABLE:
        counts["tables"] += 1
        print(f"      [TABLE p{page}] {item.caption_text(doc)[:80]}")
    elif item.label == DocItemLabel.FORMULA:
        counts["formulas"] += 1

print("\n", counts)
doc.save_as_markdown(out / "chapter.md", image_mode=ImageRefMode.REFERENCED)
doc.save_as_json(out / "chapter.json", image_mode=ImageRefMode.REFERENCED)
print("Saved to", out)