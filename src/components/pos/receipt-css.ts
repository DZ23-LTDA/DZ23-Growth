/** Folha própria do comprovante: a mesma na tela e no papel. Preto no branco sempre (o papel não tem tema escuro). */
export const RECEIPT_CSS = `
.rcpt{box-sizing:border-box;margin:0 auto;background:#fff;color:#000;font-family:"Courier New",ui-monospace,monospace;font-size:12px;line-height:1.35;overflow-wrap:anywhere}
.rcpt *{box-sizing:border-box}
.rcpt p,.rcpt h2,.rcpt ul,.rcpt dl,.rcpt dd,.rcpt dt{margin:0;padding:0;font-size:inherit}
.rcpt ul{list-style:none}
.rcpt h2,.rcpt .rcpt-forte{font-weight:700}
.rcpt-80mm{width:72mm}
.rcpt-58mm{width:48mm;font-size:10.5px}
.rcpt-a4{width:100%;max-width:180mm;font-size:14px}
.rcpt-centro{text-align:center}
.rcpt-bloco{border-top:1px dashed #000;margin-top:6px;padding-top:6px}
.rcpt-linha{display:flex;justify-content:space-between;gap:8px}
.rcpt-linha>:first-child{overflow-wrap:break-word}
.rcpt-linha>:last-child{text-align:right;white-space:nowrap}
.rcpt-linha>.rcpt-nome{white-space:normal}
.rcpt-item{margin-bottom:4px}
.rcpt-selo{border:1px solid #000;padding:2px 4px;margin-top:4px;text-align:center;font-weight:700}
`;
