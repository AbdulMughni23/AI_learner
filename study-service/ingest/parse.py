from .common import free_gpu

def parse(pdf, out, pages, rt):
    from docling.datamodel.accelerator_options import AcceleratorDevice, AcceleratorOptions
    from docling.datamodel.base_models import InputFormat
    from docling.datamodel.pipeline_options import PdfPipelineOptions
    from docling.datamodel.settings import settings
    from docling.document_converter import DocumentConverter, PdfFormatOption
    from docling_core.types.doc import DoclingDocument, ImageRefMode

    settings.perf.elements_batch_size = 2
    opts = PdfPipelineOptions()
    opts.do_ocr = True
    opts.do_table_structure = True
    opts.do_formula_enrichment = rt["formula_mode"] == "local"
    opts.generate_picture_images = True
    opts.images_scale = 2.0
    opts.accelerator_options = AcceleratorOptions(
        device=AcceleratorDevice.CUDA if rt["device"] == "cuda" else AcceleratorDevice.CPU)
    conv = DocumentConverter(format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=opts)})
    doc = conv.convert(str(pdf), **({"page_range": pages} if pages else {})).document
    doc.save_as_json(out / "chapter.json", image_mode=ImageRefMode.REFERENCED)
    del conv, doc
    free_gpu()
    return DoclingDocument.load_from_json(out / "chapter.json")
