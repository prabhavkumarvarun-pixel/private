'use strict';
/**
 * Restaurants and the item list the app starts with.
 * Items are shared: each one lists the restaurants that use it. The starting
 * list is only used the first time; after that the owner edits items on the
 * owner page ("Manage items").
 */

// The sample list the first version shipped with. Only used to tidy up old data:
// unused sample items are hidden when the real list is added.
const SAMPLE = [
  ['Produce', ['Onions', 'kg'], ['Tomatoes', 'kg'], ['Potatoes', 'kg'], ['Garlic', 'kg'], ['Ginger', 'kg'], ['Lettuce', 'heads'], ['Lemons', 'pcs'], ['Green chillies', 'kg'], ['Coriander', 'bunches'], ['Bell peppers', 'kg']],
  ['Meat & Seafood', ['Chicken', 'kg'], ['Lamb / Mutton', 'kg'], ['Beef', 'kg'], ['Fish', 'kg'], ['Prawns', 'kg']],
  ['Dairy & Eggs', ['Milk', 'litres'], ['Butter', 'kg'], ['Cheese', 'kg'], ['Cream', 'litres'], ['Yogurt', 'kg'], ['Eggs', 'trays'], ['Paneer', 'kg']],
  ['Dry Goods', ['Rice', 'kg'], ['Flour', 'kg'], ['Sugar', 'kg'], ['Salt', 'kg'], ['Pasta', 'kg'], ['Lentils', 'kg'], ['Bread', 'loaves']],
  ['Oils & Sauces', ['Cooking oil', 'litres'], ['Olive oil', 'litres'], ['Ketchup', 'bottles'], ['Mayonnaise', 'jars'], ['Soy sauce', 'bottles'], ['Vinegar', 'bottles']],
  ['Spices', ['Black pepper', 'kg'], ['Chilli powder', 'kg'], ['Turmeric', 'kg'], ['Cumin', 'kg'], ['Garam masala', 'kg']],
  ['Beverages', ['Soft drinks', 'cases'], ['Bottled water', 'cases'], ['Coffee', 'kg'], ['Tea', 'boxes'], ['Juice', 'litres']],
  ['Cleaning & Disposables', ['Dish soap', 'bottles'], ['Floor cleaner', 'bottles'], ['Garbage bags', 'rolls'], ['Paper towels', 'rolls'], ['Napkins', 'packs'], ['Gloves', 'boxes'], ['Takeaway boxes', 'packs'], ['Cling film', 'rolls']],
];

// From "KCE_Grocery_List_One_Page.xlsx" (74 items), categories and units added.
// Both restaurants start with all of them.
const STARTER = [
  ['Meat & Eggs', ['Chicken thigh leg boneless', 'kg'], ['Chicken leg quarter', 'kg'], ['Chicken breast', 'kg'], ['Goat', 'kg'], ['Lamb', 'kg'], ['Fish', 'kg'], ['Eggs', 'trays']],
  ['Dairy', ['Milk', 'litres'], ['Heavy cream', 'litres'], ['Butter', 'kg'], ['Cheese', 'kg'], ['Paneer', 'kg']],
  ['Vegetables & Herbs', ['White onion', 'kg'], ['Red onion', 'kg'], ['Garlic', 'kg'], ['Ginger', 'kg'], ['Coriander (fresh)', 'bunches'], ['Spring onion', 'bunches'], ['Cabbage', 'pcs'], ['Cauliflower', 'pcs'], ['Carrot', 'kg'], ['Potato', 'kg'], ['Capsicum', 'kg'], ['Zucchini', 'kg'], ['Spinach (fresh & frozen)', 'kg'], ['Basil', 'bunches'], ['Mint', 'bunches'], ['Lettuce', 'heads'], ['Green chilli', 'kg'], ['Green bell pepper', 'kg'], ['Lemon', 'pcs'], ['Tomato (fresh)', 'kg'], ['Curry leaves', 'packs']],
  ['Frozen', ['Mix veg 4 way (frozen)', 'packs'], ['Green peas (frozen)', 'packs']],
  ['Tins, Sauces & Condiments', ['Tomato whole peeled tin', 'tins'], ['Tomato puree tin', 'tins'], ['Tomato paste tin', 'tins'], ['Tomato ketchup', 'bottles'], ['Sambal', 'jars'], ['Soya sauce', 'bottles'], ['Lemon juice', 'bottles'], ['Mayonnaise (eggless)', 'jars'], ['Red food color', 'bottles'], ['Yellow food color', 'bottles']],
  ['Rice, Breads & Noodles', ['Basmati rice', 'bags'], ['Biryani rice', 'bags'], ['Tortilla wraps', 'packs'], ['Sandwich bread', 'loaves'], ['Pav bhaji pav', 'packs'], ['Momos sheets (Shanghai style)', 'packs'], ['Noodles', 'packs']],
  ['Dals & Pulses', ['Garbanzo beans (chickpeas)', 'kg'], ['Urad gota dal', 'kg'], ['Masoor dal', 'kg'], ['Peanuts', 'kg']],
  ['Oils', ['Cooking oil', 'litres'], ['Mustard oil', 'litres'], ['Fry oil', 'litres']],
  ['Dry Goods', ['Sugar', 'kg'], ['Salt', 'kg'], ['Cornstarch', 'kg'], ['Jaggery', 'kg'], ['Tamarind', 'kg'], ['MSG', 'kg']],
  ['Spices & Masalas', ['Garam masala', 'kg'], ['Tandoori masala', 'kg'], ['Coriander powder', 'kg'], ['Cumin powder (jeera)', 'kg'], ['Kasuri methi', 'kg'], ['Mustard seed', 'kg'], ['Green cardamom', 'kg'], ['Black cardamom', 'kg'], ['Aromatic powder', 'kg']],
];

// More items sent by the owner, for both restaurants. "Room freshener" was listed twice.
const EXTRA_ITEMS = [
  ['Ready-made Breads', ['Butter naan', 'packs'], ['Garlic naan', 'packs'], ['Roti (chapathi)', 'packs'], ['Parotta', 'packs']],
  ['Frozen', ['Veg patties', 'boxes'], ['Chicken patties', 'boxes'], ['Chicken momos', 'packs'], ['Fries', 'bags']],
  ['Sweets', ['Gulab jamun', 'tins'], ['Rasmalai', 'tins']],
  ['Snacks', ['Chips', 'packs'], ['Sev', 'packs']],
  ['Tins, Sauces & Condiments', ['Ranch packets', 'boxes'], ['Ketchup packets', 'boxes']],
  ['Takeaway Boxes & Cups', ['Platter boxes', 'packs'], ['Biryani boxes 28 oz', 'packs'], ['Boxes 16 oz', 'packs'], ['John boxes 8 oz', 'packs'],
    ['Appetizer round boxes 24 oz', 'packs'], ['Containers 2 oz', 'packs'], ['Containers 4 oz', 'packs'], ['Rice boxes', 'packs'], ['Samosa boxes', 'packs'],
    ['Coffee cups', 'packs'], ['Glasses', 'packs'], ['Mango lassi bottles & caps', 'packs'], ['Tamper safe', 'packs']],
  ['Plates, Cutlery & Bags', ['Plates', 'packs'], ['Napkins', 'packs'], ['Spoons', 'packs'], ['Forks', 'packs'], ['Cutlery sets', 'packs'],
    ['Plastic bags small', 'packs'], ['Plastic bags medium', 'packs'], ['Plastic bags big', 'packs'], ['Aluminum foil', 'rolls'], ['Plastic wrap', 'rolls']],
  ['Cleaning', ['Gloves', 'boxes'], ['Trash bags', 'rolls'], ['Glass cleaner', 'bottles'], ['Room freshener', 'cans']],
  ['Drinks', ['Coke', 'cases'], ['Coke Zero', 'cases'], ['Diet Coke', 'cases'], ['Sprite', 'cases'], ['Pepsi', 'cases'], ['Fanta', 'cases'],
    ['Limca', 'cases'], ['Bubly', 'cases'], ['Red Bull', 'cases'], ['Real green mango', 'cases']],
];

/** Restaurants, in display order. */
const RESTAURANTS = [
  { id: 'cb', name: 'CB' },
  { id: 'kce', name: 'KCE' },
];

const SAMPLE_ITEM_NAMES = SAMPLE.flatMap(([, ...list]) => list.map(([name]) => name));

module.exports = { RESTAURANTS, STARTER, EXTRA_ITEMS, SAMPLE_ITEM_NAMES };
