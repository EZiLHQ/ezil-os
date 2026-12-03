// SPDX-License-Identifier: GPL-2.0-only
/*
 * ezil-poc topwin: provide the L1 table xnu.ko expects for the top window.
 *
 * xnu.ko's native path (run_m2b) links the hosted kernel at its own high
 * address (at least 0xffffffe000000000, inside TTBR1's top 512 GiB window)
 * and asks fki_window_l1() for the L1 table covering it. fki_window_l1()
 * only READS TTBR1's level-0 slot -- it never allocates the table -- so the
 * host kernel must already have one there.
 *
 * Upstream's tested hosts run Linux 7.0 kernels that evidently do. A stock
 * 48-bit arm64 kernel like this guest's 6.8 maps nothing there: the linear
 * map, the kernel image, vmalloc, the fixmap and vmemmap
 * (VMEMMAP_START 0xfffffc0000000000, level-0 slot 504) all sit below the top
 * window, so its slot stays empty and fki_window_l1() returns -ENOENT,
 * which is exactly where the first hosted boot stopped.
 *
 * This module provides the missing host contract: if the slot is empty,
 * install one zeroed page as its L1 table. It accepts a slot that is already
 * a table (the host provides one), refuses a slot holding anything else, and
 * never removes the entry on unload: the hosted kernel's own entries live in
 * that table from xnu.ko's insmod until it halts.
 *
 * The level-0 table is the kernel's own swapper_pg_dir, in the write-protected
 * part of the kernel image: the first version of this module read the slot
 * fine and took a kernel fault on the write, and set_memory_ro/rw cannot
 * help, because arm64's change_memory_common() refuses any address that is
 * not inside a vmalloc area. But the read-only bit actually lives in the
 * linear-map PTE of that page, and every page-table level below the kernel's
 * rodata level-0 table was allocated by the kernel's own memory code and is
 * writable. So the module walks down there -- the same walk
 * fki_window_l1() makes -- and clears PTE_RDONLY for the one write, the
 * very flip the kernel's own rodata_full path (__change_memory_common)
 * applies to the same PTE, then puts it straight back.
 */
#include <linux/bits.h>
#include <linux/gfp.h>
#include <linux/init.h>
#include <linux/mm.h>
#include <linux/module.h>
#include <linux/printk.h>
#include <asm/barrier.h>
#include <asm/page.h>
#include <asm/pgtable-hwdef.h>
#include <asm/sysreg.h>
#include <asm/tlbflush.h>

MODULE_LICENSE("GPL");

/*
 * The level-0 slot covering [0xffffff8000000000, 2^64). Every link address
 * xnu.ko accepts (>= 0xffffffe000000000) falls inside it, whichever kernel
 * collection was linked, so a constant is the whole contract.
 */
#define TOPWIN_SLOT 511

/*
 * Flip the linear-map PTE of one kernel page between read-only and writable.
 * The walk starts from the level-0 table fki_window_l1() itself uses, and
 * only reads it; every write lands in the levels below, which the kernel
 * allocated at boot. This kernel has RODATA_FULL_DEFAULT_ENABLED, so the
 * linear map is page-granular all the way down and the walk reaches a pte.
 * Returns 0, or -ENOENT when the walk does not end at a present pte.
 */
static int topwin_pte_write(u64 *l0, unsigned long va, bool writable)
{
	u64 *tbl = l0;
	u64 pte;
	int level;

	for (level = 0; level < 3; level++) { /* L0 -> the L3 table */
		u64 e = READ_ONCE(tbl[(va >> (39 - 9 * level)) & 511]);

		if ((e & 3) != 3)
			return -ENOENT;
		tbl = phys_to_virt(e & GENMASK_ULL(47, 12));
	}

	pte = READ_ONCE(tbl[(va >> 12) & 511]);
	if (!(pte & 1)) {
		pr_err("topwin: the level-0 table's own mapping has no pte\n");
		return -ENOENT;
	}
	/* A contiguous hint would make the change apply to its whole group;
	 * the kernel does not set one on rodata_full mappings, but drop it
	 * rather than corrupt a group that had one. */
	pte &= ~(u64)PTE_CONT;
	if (writable)
		pte = (pte | (u64)PTE_WRITE) & ~(u64)PTE_RDONLY;
	else
		pte = (pte | (u64)PTE_RDONLY) & ~(u64)PTE_WRITE;
	WRITE_ONCE(tbl[(va >> 12) & 511], pte);
	dsb(ishst);
	flush_tlb_kernel_range(va, va + PAGE_SIZE);
	return 0;
}

static int __init topwin_init(void)
{
	u64 ttbr1 = read_sysreg(ttbr1_el1) & GENMASK_ULL(47, 1);
	u64 *l0 = phys_to_virt(ttbr1 & ~0xfffULL);
	u64 entry = READ_ONCE(l0[TOPWIN_SLOT]);
	struct page *page;
	u64 table;
	int err;

	pr_info("topwin: ttbr1 0x%llx, l0[%u] 0x%llx\n", ttbr1, TOPWIN_SLOT, entry);

	if ((entry & 3) == 3) {
		pr_info("topwin: the host already provides the top window's L1 table\n");
		return 0;
	}
	if (entry) {
		pr_err("topwin: l0[%u] is neither a table nor empty; refusing to touch it\n",
		       TOPWIN_SLOT);
		return -EPERM;
	}

	page = alloc_pages(GFP_KERNEL | __GFP_ZERO, 0);
	if (!page)
		return -ENOMEM;
	table = page_to_phys(page);

	err = topwin_pte_write(l0, (unsigned long)l0, true);
	if (err) {
		pr_err("topwin: could not make the level-0 table writable: %d\n", err);
		return err;
	}
	l0[TOPWIN_SLOT] = table | 3;
	dsb(ishst);
	err = topwin_pte_write(l0, (unsigned long)l0, false);
	if (err)
		pr_err("topwin: the level-0 table is left writable: %d\n", err);

	pr_info("topwin: installed the top window's L1 table at phys 0x%llx\n", table);
	return 0;
}

static void __exit topwin_exit(void)
{
	/* Deliberately empty; see the comment at the top of the file. */
}

module_init(topwin_init);
module_exit(topwin_exit);
