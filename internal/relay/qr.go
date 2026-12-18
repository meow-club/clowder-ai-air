package relay

import (
	"errors"
	"fmt"
	"strings"
)

type qrSpec struct {
	version    int
	ecPerBlock int
	g1Blocks   int
	g1Data     int
	g2Blocks   int
	g2Data     int
	align      []int
}

// ISO/IEC 18004 Error Correction Level L specifications for Versions 1..20 (up to 858 bytes).
var qrSpecsL = []qrSpec{
	{1, 7, 1, 19, 0, 0, nil},
	{2, 10, 1, 34, 0, 0, []int{6, 18}},
	{3, 15, 1, 55, 0, 0, []int{6, 22}},
	{4, 20, 1, 80, 0, 0, []int{6, 26}},
	{5, 26, 1, 108, 0, 0, []int{6, 30}},
	{6, 18, 2, 68, 0, 0, []int{6, 34}},
	{7, 20, 2, 78, 0, 0, []int{6, 22, 38}},
	{8, 24, 2, 97, 0, 0, []int{6, 24, 42}},
	{9, 30, 2, 116, 0, 0, []int{6, 26, 46}},
	{10, 18, 2, 68, 2, 69, []int{6, 28, 50}},
	{11, 20, 4, 81, 0, 0, []int{6, 30, 54}},
	{12, 24, 2, 92, 2, 93, []int{6, 32, 58}},
	{13, 26, 4, 107, 0, 0, []int{6, 34, 62}},
	{14, 30, 3, 115, 1, 116, []int{6, 26, 46, 66}},
	{15, 22, 5, 87, 1, 88, []int{6, 26, 48, 70}},
	{16, 24, 5, 98, 1, 99, []int{6, 26, 50, 74}},
	{17, 28, 1, 107, 5, 108, []int{6, 30, 54, 78}},
	{18, 30, 5, 120, 1, 121, []int{6, 30, 56, 82}},
	{19, 28, 3, 113, 4, 114, []int{6, 30, 58, 86}},
	{20, 28, 3, 107, 5, 108, []int{6, 34, 62, 90}},
}

func (s qrSpec) totalDataBytes() int {
	return s.g1Blocks*s.g1Data + s.g2Blocks*s.g2Data
}

// EncodeQR encodes raw bytes into an ISO/IEC 18004 QR Code matrix (Byte mode, ECC Level L).
func EncodeQR(data []byte) ([][]bool, error) {
	if len(data) == 0 {
		return nil, errors.New("empty qr payload")
	}
	var spec *qrSpec
	for i := range qrSpecsL {
		s := &qrSpecsL[i]
		countBits := 8
		if s.version >= 10 {
			countBits = 16
		}
		neededBits := 4 + countBits + len(data)*8
		if neededBits <= s.totalDataBytes()*8 {
			spec = s
			break
		}
	}
	if spec == nil {
		return nil, fmt.Errorf("qr payload too large (%d bytes)", len(data))
	}

	codewords := buildDataCodewords(data, *spec)
	finalBytes := interleaveWithECC(codewords, *spec)

	size := spec.version*4 + 17
	baseMod := make([][]bool, size)
	isFunc := make([][]bool, size)
	for y := 0; y < size; y++ {
		baseMod[y] = make([]bool, size)
		isFunc[y] = make([]bool, size)
	}
	drawFunctionPatterns(baseMod, isFunc, *spec)
	placeDataBits(baseMod, isFunc, finalBytes)

	// Evaluate all 8 masks and choose minimum penalty score.
	bestMask := 0
	bestPenalty := int(^uint(0) >> 1)
	var bestGrid [][]bool
	for mask := 0; mask < 8; mask++ {
		cand := cloneGrid(baseMod)
		applyMask(cand, isFunc, mask)
		drawFormatBits(cand, 1, mask) // ECC Level L format bits = 01
		if spec.version >= 7 {
			drawVersionBits(cand, spec.version)
		}
		p := evaluatePenalty(cand)
		if p < bestPenalty {
			bestPenalty = p
			bestMask = mask
			bestGrid = cand
		}
	}
	_ = bestMask
	return bestGrid, nil
}

// RenderQRSVG renders text as a crisp monochrome SVG QR code with a 4-module quiet zone.
func RenderQRSVG(text string) (string, error) {
	grid, err := EncodeQR([]byte(text))
	if err != nil {
		return "", err
	}
	n := len(grid)
	quiet := 4
	total := n + quiet*2
	var path strings.Builder
	for y := 0; y < n; y++ {
		for x := 0; x < n; x++ {
			if grid[y][x] {
				fmt.Fprintf(&path, "M%d,%dh1v1h-1z", x+quiet, y+quiet)
			}
		}
	}
	return fmt.Sprintf(
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d %d" shape-rendering="crispEdges"><rect width="100%%" height="100%%" fill="#ffffff"/><path d="%s" fill="#171715"/></svg>`,
		total, total, path.String(),
	), nil
}

// RenderQRUnicode renders text as compact UTF-8 half-block art for terminal output.
func RenderQRUnicode(text string) (string, error) {
	grid, err := EncodeQR([]byte(text))
	if err != nil {
		return "", err
	}
	n := len(grid)
	quiet := 2
	total := n + quiet*2
	at := func(x, y int) bool {
		gx, gy := x-quiet, y-quiet
		if gx < 0 || gy < 0 || gx >= n || gy >= n {
			return false
		}
		return grid[gy][gx]
	}
	var sb strings.Builder
	for y := 0; y < total; y += 2 {
		for x := 0; x < total; x++ {
			top := at(x, y)
			bot := false
			if y+1 < total {
				bot = at(x, y+1)
			}
			switch {
			case top && bot:
				sb.WriteString("█")
			case top && !bot:
				sb.WriteString("▀")
			case !top && bot:
				sb.WriteString("▄")
			default:
				sb.WriteString(" ")
			}
		}
		sb.WriteByte('\n')
	}
	return sb.String(), nil
}

type bitBuf struct {
	bits []bool
}

func (b *bitBuf) appendBits(val, length int) {
	for i := length - 1; i >= 0; i-- {
		b.bits = append(b.bits, ((val>>i)&1) != 0)
	}
}

func buildDataCodewords(data []byte, spec qrSpec) []byte {
	var bb bitBuf
	bb.appendBits(0x4, 4) // Byte mode indicator
	countBits := 8
	if spec.version >= 10 {
		countBits = 16
	}
	bb.appendBits(len(data), countBits)
	for _, ch := range data {
		bb.appendBits(int(ch), 8)
	}
	capBits := spec.totalDataBytes() * 8
	term := capBits - len(bb.bits)
	if term > 4 {
		term = 4
	}
	bb.appendBits(0, term)
	for len(bb.bits)%8 != 0 {
		bb.bits = append(bb.bits, false)
	}
	padBytes := []int{0xEC, 0x11}
	for i := 0; len(bb.bits) < capBits; i++ {
		bb.appendBits(padBytes[i%2], 8)
	}
	out := make([]byte, len(bb.bits)/8)
	for i := range out {
		var v byte
		for j := 0; j < 8; j++ {
			if bb.bits[i*8+j] {
				v |= 1 << (7 - j)
			}
		}
		out[i] = v
	}
	return out
}

func gfMul(x, y byte) byte {
	var z byte
	for i := 7; i >= 0; i-- {
		z = (z << 1) ^ ((z >> 7) * 0x1D)
		if ((y >> i) & 1) != 0 {
			z ^= x
		}
	}
	return z
}

func rsGenerator(degree int) []byte {
	poly := make([]byte, degree)
	poly[degree-1] = 1
	root := byte(1)
	for i := 0; i < degree; i++ {
		for j := 0; j < degree; j++ {
			poly[j] = gfMul(poly[j], root)
			if j+1 < degree {
				poly[j] ^= poly[j+1]
			}
		}
		root = gfMul(root, 0x02)
	}
	return poly
}

func rsRemainder(data, gen []byte) []byte {
	rem := make([]byte, len(gen))
	for _, b := range data {
		factor := b ^ rem[0]
		copy(rem, rem[1:])
		rem[len(rem)-1] = 0
		for i, g := range gen {
			rem[i] ^= gfMul(g, factor)
		}
	}
	return rem
}

func interleaveWithECC(data []byte, spec qrSpec) []byte {
	gen := rsGenerator(spec.ecPerBlock)
	totalBlocks := spec.g1Blocks + spec.g2Blocks
	dataBlocks := make([][]byte, 0, totalBlocks)
	eccBlocks := make([][]byte, 0, totalBlocks)

	pos := 0
	for i := 0; i < spec.g1Blocks; i++ {
		blk := data[pos : pos+spec.g1Data]
		pos += spec.g1Data
		dataBlocks = append(dataBlocks, blk)
		eccBlocks = append(eccBlocks, rsRemainder(blk, gen))
	}
	for i := 0; i < spec.g2Blocks; i++ {
		blk := data[pos : pos+spec.g2Data]
		pos += spec.g2Data
		dataBlocks = append(dataBlocks, blk)
		eccBlocks = append(eccBlocks, rsRemainder(blk, gen))
	}

	maxDataLen := spec.g1Data
	if spec.g2Data > maxDataLen {
		maxDataLen = spec.g2Data
	}
	out := make([]byte, 0, len(data)+totalBlocks*spec.ecPerBlock)
	for i := 0; i < maxDataLen; i++ {
		for _, blk := range dataBlocks {
			if i < len(blk) {
				out = append(out, blk[i])
			}
		}
	}
	for i := 0; i < spec.ecPerBlock; i++ {
		for _, blk := range eccBlocks {
			out = append(out, blk[i])
		}
	}
	return out
}

func drawFunctionPatterns(mod, isFunc [][]bool, spec qrSpec) {
	size := len(mod)
	setFn := func(x, y int, dark bool) {
		if x >= 0 && y >= 0 && x < size && y < size {
			mod[y][x] = dark
			isFunc[y][x] = true
		}
	}

	// Timing patterns
	for i := 0; i < size; i++ {
		setFn(6, i, i%2 == 0)
		setFn(i, 6, i%2 == 0)
	}

	// 3 Finder patterns + separators
	drawFinder := func(cx, cy int) {
		for dy := -4; dy <= 4; dy++ {
			for dx := -4; dx <= 4; dx++ {
				dist := maxAbs(dx, dy)
				setFn(cx+dx, cy+dy, dist != 2 && dist != 4)
			}
		}
	}
	drawFinder(3, 3)
	drawFinder(size-4, 3)
	drawFinder(3, size-4)

	// Alignment patterns
	for i, cy := range spec.align {
		for j, cx := range spec.align {
			if (i == 0 && j == 0) || (i == 0 && j == len(spec.align)-1) || (i == len(spec.align)-1 && j == 0) {
				continue
			}
			for dy := -2; dy <= 2; dy++ {
				for dx := -2; dx <= 2; dx++ {
					setFn(cx+dx, cy+dy, maxAbs(dx, dy) != 1)
				}
			}
		}
	}

	// Reserve format info areas + dark module
	for i := 0; i <= 8; i++ {
		if i != 6 {
			setFn(8, i, false)
			setFn(i, 8, false)
		}
	}
	for i := size - 8; i < size; i++ {
		setFn(8, i, false)
		setFn(i, 8, false)
	}
	setFn(8, size-8, true)

	// Reserve version info areas for version >= 7
	if spec.version >= 7 {
		for i := 0; i < 6; i++ {
			for j := 0; j < 3; j++ {
				setFn(size-11+j, i, false)
				setFn(i, size-11+j, false)
			}
		}
	}
}

func placeDataBits(mod, isFunc [][]bool, data []byte) {
	size := len(mod)
	bitIdx := 0
	totalBits := len(data) * 8
	for right := size - 1; right >= 1; right -= 2 {
		if right == 6 {
			right = 5
		}
		upward := ((right + 1) & 2) == 0
		for vert := 0; vert < size; vert++ {
			y := vert
			if upward {
				y = size - 1 - vert
			}
			for j := 0; j < 2; j++ {
				x := right - j
				if !isFunc[y][x] {
					dark := false
					if bitIdx < totalBits {
						dark = ((data[bitIdx>>3] >> (7 - (bitIdx & 7))) & 1) != 0
						bitIdx++
					}
					mod[y][x] = dark
				}
			}
		}
	}
}

func applyMask(mod, isFunc [][]bool, mask int) {
	size := len(mod)
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			if isFunc[y][x] {
				continue
			}
			var inv bool
			switch mask {
			case 0:
				inv = (x+y)%2 == 0
			case 1:
				inv = y%2 == 0
			case 2:
				inv = x%3 == 0
			case 3:
				inv = (x+y)%3 == 0
			case 4:
				inv = (x/3+y/2)%2 == 0
			case 5:
				inv = (x*y)%2+(x*y)%3 == 0
			case 6:
				inv = ((x*y)%2+(x*y)%3)%2 == 0
			case 7:
				inv = ((x+y)%2+(x*y)%3)%2 == 0
			}
			if inv {
				mod[y][x] = !mod[y][x]
			}
		}
	}
}

func drawFormatBits(mod [][]bool, eccFormatBits, mask int) {
	size := len(mod)
	data := (eccFormatBits << 3) | mask
	rem := data
	for i := 0; i < 10; i++ {
		rem = (rem << 1) ^ ((rem >> 9) * 0x537)
	}
	bits := ((data << 10) | rem) ^ 0x5412

	bit := func(i int) bool { return ((bits >> i) & 1) != 0 }

	// Copy 1: around top-left finder
	for i := 0; i <= 5; i++ {
		mod[i][8] = bit(i)
	}
	mod[7][8] = bit(6)
	mod[8][8] = bit(7)
	mod[8][7] = bit(8)
	for i := 9; i < 15; i++ {
		mod[8][14-i] = bit(i)
	}

	// Copy 2: top-right & bottom-left
	for i := 0; i < 8; i++ {
		mod[8][size-1-i] = bit(i)
	}
	for i := 8; i < 15; i++ {
		mod[size-15+i][8] = bit(i)
	}
	mod[size-8][8] = true
}

func drawVersionBits(mod [][]bool, version int) {
	size := len(mod)
	rem := version
	for i := 0; i < 12; i++ {
		rem = (rem << 1) ^ ((rem >> 11) * 0x1F25)
	}
	bits := (version << 12) | rem
	for i := 0; i < 18; i++ {
		dark := ((bits >> i) & 1) != 0
		a := size - 11 + i%3
		b := i / 3
		mod[b][a] = dark
		mod[a][b] = dark
	}
}

func evaluatePenalty(mod [][]bool) int {
	size := len(mod)
	score := 0

	// Rule 1: adjacent same-color runs >= 5
	for y := 0; y < size; y++ {
		runColor := mod[y][0]
		runLen := 1
		for x := 1; x < size; x++ {
			if mod[y][x] == runColor {
				runLen++
			} else {
				if runLen >= 5 {
					score += runLen - 2
				}
				runColor = mod[y][x]
				runLen = 1
			}
		}
		if runLen >= 5 {
			score += runLen - 2
		}
	}
	for x := 0; x < size; x++ {
		runColor := mod[0][x]
		runLen := 1
		for y := 1; y < size; y++ {
			if mod[y][x] == runColor {
				runLen++
			} else {
				if runLen >= 5 {
					score += runLen - 2
				}
				runColor = mod[y][x]
				runLen = 1
			}
		}
		if runLen >= 5 {
			score += runLen - 2
		}
	}

	// Rule 2: 2x2 same-color blocks
	for y := 0; y < size-1; y++ {
		for x := 0; x < size-1; x++ {
			c := mod[y][x]
			if c == mod[y][x+1] && c == mod[y+1][x] && c == mod[y+1][x+1] {
				score += 3
			}
		}
	}

	// Rule 4: dark ratio balance
	dark := 0
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			if mod[y][x] {
				dark++
			}
		}
	}
	total := size * size
	k := (absInt(dark*20-total*10) + total - 1) / total
	if k > 0 {
		score += (k - 1) * 10
	}
	return score
}

func cloneGrid(src [][]bool) [][]bool {
	out := make([][]bool, len(src))
	for i := range src {
		out[i] = append([]bool(nil), src[i]...)
	}
	return out
}

func maxAbs(a, b int) int {
	a = absInt(a)
	b = absInt(b)
	if a > b {
		return a
	}
	return b
}

func absInt(x int) int {
	if x < 0 {
		return -x
	}
	return x
}
