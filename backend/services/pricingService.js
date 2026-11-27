import mongoose from 'mongoose';
import Product from '../models/Product.js';
import ExcludedProduct from '../models/ExcludedProduct.js';
import UnavailableProduct from '../models/UnavailableProduct.js';
import { products as staticProducts } from '../data/products.js';

// Catégories du catalogue statique qui ne sont pas vendues (cf. productController)
const EXCLUDED_CATEGORIES = ['Chaussures'];
const MAX_QUANTITY = 100;
const MAX_ITEMS = 50;

export class PricingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PricingError';
    this.status = 400;
  }
}

/**
 * Reconstruit les articles d'une commande à partir du catalogue serveur.
 * Le prix, le nom et l'image envoyés par le client sont ignorés : seuls
 * l'identifiant produit et la quantité sont pris en compte.
 *
 * @returns {{ items: Array, totalAmount: number }}
 */
export const resolveOrderItems = async (rawItems) => {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new PricingError('La commande doit contenir au moins un article');
  }
  if (rawItems.length > MAX_ITEMS) {
    throw new PricingError(`Une commande ne peut pas dépasser ${MAX_ITEMS} articles différents`);
  }

  const requested = rawItems.map((item) => {
    const rawId = item?.product_id ?? item?.productId ?? item?.id ?? item?._id;
    const productId = rawId != null ? String(rawId).trim() : '';
    const quantity = Number(item?.quantity);

    if (!productId) {
      throw new PricingError('Identifiant produit manquant');
    }
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      throw new PricingError(`Quantité invalide pour le produit ${productId}`);
    }
    return { productId, quantity };
  });

  const dbIds = [...new Set(
    requested.map((r) => r.productId).filter((id) => mongoose.Types.ObjectId.isValid(id) && /^[a-f0-9]{24}$/i.test(id))
  )];

  const [dbProducts, excluded, unavailable] = await Promise.all([
    dbIds.length ? Product.find({ _id: { $in: dbIds } }).lean() : [],
    ExcludedProduct.find().lean(),
    UnavailableProduct.find().lean(),
  ]);

  const dbById = new Map(dbProducts.map((p) => [p._id.toString(), p]));
  const excludedIds = new Set(excluded.map((e) => e.staticId));
  const unavailableIds = new Set(unavailable.map((u) => u.staticId));
  const staticById = new Map(staticProducts.map((p) => [p.id, p]));

  let totalAmount = 0;
  const items = requested.map(({ productId, quantity }) => {
    let product = dbById.get(productId);
    let available = product ? product.available !== false : false;

    if (!product) {
      const staticProduct = staticById.get(productId);
      if (
        staticProduct &&
        !excludedIds.has(productId) &&
        !EXCLUDED_CATEGORIES.includes(staticProduct.category)
      ) {
        product = staticProduct;
        available = !unavailableIds.has(productId);
      }
    }

    if (!product) {
      throw new PricingError(`Produit introuvable ou retiré du catalogue : ${productId}`);
    }
    if (!available) {
      throw new PricingError(`Produit indisponible : ${product.name}`);
    }

    const price = Number(product.price);
    if (!Number.isFinite(price) || price <= 0) {
      throw new PricingError(`Prix invalide pour le produit : ${product.name}`);
    }

    totalAmount += price * quantity;

    return {
      product_id: productId,
      productId,
      name: product.name,
      price,
      quantity,
      image: product.image || null,
    };
  });

  return { items, totalAmount: Math.round(totalAmount) };
};
